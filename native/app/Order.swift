// The order of the windows. An app may put one of its own on top of all others when it is pressed there, though the user goes on
// typing in theirs: then theirs goes back on top, and their keyboard stays where it is.
import AppKit

struct Order {
  /// What the user's app may take to put theirs back.
  private static let patience = 0.06

  private let window: CGWindowID
  /// Nil if there is nothing to keep: the user is in the same app, or the window is above theirs already.
  private var users: (pid: pid_t, window: CGWindowID)?

  init(of target: Target) {
    window = target.window
    guard let front = KeyWindow.users, let top = front.window, front.pid != target.pid,
      !isAbove(top)
    else { return }
    users = (front.pid, top)
  }

  private func isAbove(_ other: CGWindowID) -> Bool {
    let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], other) as? [[String: Any]]
    return above?.contains { $0[kCGWindowNumber as String] as? CGWindowID == window } ?? false
  }

  func restore() {
    guard let users, isAbove(users.window) else { return }
    let app = AXUIElementCreateApplication(users.pid)
    AXUIElementSetMessagingTimeout(app, 0.2)
    let windows: [AXUIElement] = app.value(kAXWindowsAttribute) ?? []
    guard let theirs = windows.first(where: { $0.windowNumber == users.window }) else { return }
    // Right after the press the first one may get lost.
    for _ in 0..<3 {
      AXUIElementPerformAction(theirs, kAXRaiseAction as CFString)
      let deadline = Date(timeIntervalSinceNow: Self.patience)
      while isAbove(users.window), Date() < deadline { Thread.sleep(forTimeInterval: 0.002) }
      if !isAbove(users.window) { return }
    }
  }

  func keep(for seconds: Double) {
    let deadline = Date(timeIntervalSinceNow: seconds)
    while Date() < deadline {
      restore()
      Thread.sleep(forTimeInterval: 0.003)
    }
  }
}
