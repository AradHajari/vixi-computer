// One click, or only a move of the mouse, in a window whose app does not say what is in it.
import AppKit

struct Click: Decodable {
  /// In the window's own points.
  let at: [Double]
  /// None for a move.
  let count: Int64
  let isRight: Bool
  let modifiers: [String]

  private static let press = 0.03

  func send(to window: UInt32, expectedPid: pid_t? = nil, stopped: @escaping () -> Bool = { false })
    throws
  {
    let target = try Target.find(window, expectedPid: expectedPid)
    guard at.count == 2, (0...3).contains(count) else {
      throw PenError(code: "invalid", message: "not a click")
    }
    let point = CGPoint(x: at[0], y: at[1])
    guard CGRect(origin: .zero, size: target.frame.size).contains(point) else {
      throw PenError(code: "invalid", message: "the point lies outside the window")
    }
    let order = Order(of: target)
    defer {
      target.waitForApp()
      order.restore()
    }
    try target.activate()
    if count > 0 { target.prime(at: point) }
    try target.holding(modifiers) { flags in
      func move() { target.mouse(.mouseMoved, at: point, phase: 2, clicks: 0, flags: flags) }
      // An app may take the first one for the mouse coming in.
      move()
      Thread.sleep(forTimeInterval: 0.016)
      if count == 0 { move() }
      for click in stride(from: 1, through: count, by: 1) {
        if stopped() { throw PenError(code: "stopped", message: "stopped") }
        if KeyWindow.isBlockedByUser(pid: target.pid, window: target.window) {
          throw PenError(
            code: "user_active",
            message: "another window of this app is in front. Wait until the user switches apps")
        }
        // Right before the press, so that nothing gets between them. Blender also takes the second press for a click of its own
        // only after a move.
        move()
        let (down, up): (CGEventType, CGEventType) =
          isRight ? (.rightMouseDown, .rightMouseUp) : (.leftMouseDown, .leftMouseUp)
        let button: CGMouseButton = isRight ? .right : .left
        target.mouse(down, at: point, phase: 3, clicks: click, button: button, flags: flags)
        order.keep(for: Self.press)
        target.mouse(up, at: point, phase: 3, clicks: click, button: button, flags: flags)
        // An app has to have dealt with the first click when the second one comes.
        Thread.sleep(forTimeInterval: click < count ? 0.1 : 0.03)
      }
    }
  }
}
