// Pen strokes as window-routed mouse events.
import AppKit

struct PenJob {
  let window: UInt32
  let strokes: [[CGPoint]]
  /// Seconds from press to release of each stroke.
  let duration: Double

  private static let maxPoints = 100_000

  /// Each stroke as x, y, x, y and so on.
  init(window: UInt32, strokes flat: [[Double]], ms: Double) throws {
    strokes = flat.map { flat in
      stride(from: 0, to: flat.count - 1, by: 2).map { CGPoint(x: flat[$0], y: flat[$0 + 1]) }
    }
    guard !strokes.isEmpty, strokes.allSatisfy({ $0.count > 1 }),
      strokes.reduce(0, { $0 + $1.count }) <= Self.maxPoints
    else { throw PenError(code: "invalid", message: "a stroke needs at least two points") }
    self.window = window
    duration = min(max(ms, 0), 10_000) / 1000
  }
}

final class Pen {
  /// Time between two moves of the pen: apps that read input once per frame still see every point.
  private static let step = 1.0 / 120
  private static let gap = 0.03
  /// What an app takes to show a move. The cursor is told that much later, so that it stays with the ink and not ahead.
  private static let redraw = 0.025
  private let job: PenJob
  private let stopped: () -> Bool
  private let moved: (CGPoint) -> Void

  init(_ job: PenJob, stopped: @escaping () -> Bool, moved: @escaping (CGPoint) -> Void) {
    self.job = job
    self.stopped = stopped
    self.moved = moved
  }

  func draw() throws { try find().whileActive(draw) }

  private func draw(in first: Target) throws {
    var target = first
    target.prime(at: job.strokes[0][0])
    for stroke in job.strokes {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      target = try find()
      try draw(stroke, in: target)
      Thread.sleep(forTimeInterval: Self.gap)
    }
  }

  private func draw(_ stroke: [CGPoint], in target: Target) throws {
    guard let first = stroke.first, let last = stroke.last else { return }
    target.mouse(.mouseMoved, at: first, phase: 2, clicks: 0)
    moved(first)
    var at = first
    target.mouse(.leftMouseDown, at: first, phase: 3)
    // Whatever happens, the pen comes up: a button left down would turn the app's next move into a drag.
    defer { target.mouse(.leftMouseUp, at: at, phase: 3) }
    Thread.sleep(forTimeInterval: 0.016)

    let start = CACurrentMediaTime()
    let pace = max(Self.step, job.duration / Double(max(1, stroke.count - 1)))
    let behind = Int((Self.redraw / pace).rounded())
    for (i, point) in stroke.dropFirst().enumerated() {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      target.mouse(.leftMouseDragged, at: point, phase: 3)
      moved(stroke[max(0, i + 1 - behind)])
      at = point
      // Against the clock, so that a late wake-up does not slow the whole stroke down.
      Thread.sleep(
        until: Date(timeIntervalSinceNow: start + Double(i + 1) * pace - CACurrentMediaTime()))
    }
    at = last
    Thread.sleep(forTimeInterval: Self.redraw)
    moved(last)
  }

  /// The window as it is now: it may have moved since the last stroke.
  private func find() throws -> Target {
    let target = try Target.find(job.window)
    let inside = CGRect(origin: .zero, size: target.frame.size)
    guard job.strokes.allSatisfy({ $0.allSatisfy(inside.contains) }) else {
      throw PenError(code: "invalid", message: "a point lies outside the window")
    }
    return target
  }
}
