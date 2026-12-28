// Which window the keyboard is in. Each app has one key window of its own, also behind the others, and that is where text sent
// to the app goes. The user's keyboard is in the key window of the app in front.
import AppKit

enum KeyWindow {
  private static let patience = 0.15

  /// The user's: the app in front, and its window on top.
  static var users: (pid: pid_t, window: CGWindowID?)? {
    guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return nil }
    return (pid, SkyLight.topWindow(of: pid))
  }

  struct Place: Equatable {
    let pid: pid_t
    let window: CGWindowID
  }

  /// Where the user's keys go. Nil while the app in front does not know yet that it is or has no verified focused window.
  static var place: Place? {
    guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, Float(patience))
    guard app.value(kAXFrontmostAttribute) == true,
      let window = app.element(kAXFocusedWindowAttribute)?.windowNumber
    else { return nil }
    return Place(pid: pid, window: window)
  }

  /// Whether the user's keys go back to the exact original process and window before buffered keys are replayed.
  static func isBack(_ before: Place?) -> Bool {
    guard let before else { return false }
    let deadline = Date(timeIntervalSinceNow: 1)
    repeat {
      if let now = place, now == before {
        return true
      }
      Thread.sleep(forTimeInterval: 0.005)
    } while Date() < deadline
    return false
  }

  /// Whether the user is in, or just clicked into, another window of `pid`.
  static func isBlockedByUser(pid: pid_t, window: CGWindowID) -> Bool {
    if let front = KeyWindow.users, front.pid == pid, front.window != window { return true }
    return FrontGuard.isChoosingOtherWindow(of: pid, not: window)
  }

  /// Moves the app's keyboard to `window` only while the user is not in or switching to another window of it.
  @discardableResult
  static func moveForAgent(in pid: pid_t, to window: CGWindowID, again: Bool = false) throws -> Bool {
    try moveChecked(in: pid, to: window, again: again, guardUser: true)
  }

  /// If an in-flight background step left another window of the frontmost app key while `window` is visually on top,
  /// give the keyboard back to `window`.
  static func repairFocusedWindow(in pid: pid_t, to window: CGWindowID) {
    guard users?.pid == pid, SkyLight.topWindow(of: pid) == window else { return }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.3)
    guard let rawFocused = app.element(kAXFocusedWindowAttribute)?.windowNumber else { return }
    let focused = SkyLight.resolveContentWindow(rawFocused, pid: pid)
    guard focused != window else { return }
    move(in: pid, to: window, again: true)
  }

  /// Gives an app's keyboard to one of its windows, without bringing either to the front. The app has to take itself for the
  /// active one: many drop the keys they get after the user has left them. A window that takes no keyboard, such as a palette,
  /// leaves it where it was. Returns whether there was anything to do. `again` does it in any case.
  @discardableResult
  static func move(in pid: pid_t, to window: CGWindowID, again: Bool = false) -> Bool {
    (try? moveChecked(in: pid, to: window, again: again, guardUser: false)) ?? false
  }

  private static func moveChecked(
    in pid: pid_t, to window: CGWindowID, again: Bool, guardUser: Bool
  ) throws -> Bool {
    func check() throws {
      if guardUser && isBlockedByUser(pid: pid, window: window) {
        throw PenError(
          code: "user_active",
          message: "another window of this app is in front. Wait until the user switches apps")
      }
    }
    try check()
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    var focused: CGWindowID? { app.element(kAXFocusedWindowAttribute)?.windowNumber }
    var isActive: Bool { app.value(kAXFrontmostAttribute) ?? false }
    func wait(until isDone: () -> Bool) {
      let deadline = Date(timeIntervalSinceNow: patience)
      while !isDone(), Date() < deadline { Thread.sleep(forTimeInterval: 0.005) }
    }
    /// An app that is active already does not change its key window, and one that is busy sees only the last of the two.
    func activate(_ targetWindow: CGWindowID) throws {
      try check()
      SkyLight.activate(window: targetWindow, false)
      wait { !isActive }
      try check()
      SkyLight.activate(window: targetWindow, true)
      SkyLight.makeKey(window: targetWindow)
      wait { isActive && focused == targetWindow }
    }
    let before = focused
    let wasActive = isActive
    if before == window, wasActive, !again { return false }
    // To be told that it is not active lets its open panels take the keyboard back later, and they come up with that.
    if wasActive, !again {
      try check()
      SkyLight.moveKeys(to: window)
      wait { focused == window }
      if focused == window { return true }
    }
    try activate(window)
    // While text is suggested as one types, the focused window is one of another process.
    if let before, focused != window, SkyLight.owner(of: before) == pid {
      try activate(before)
    }
    return true
  }

  /// Once no agent works in an app any more it is told that it is not active, unless the user is in it: until then its palettes
  /// are on the screen.
  static func release(_ pid: pid_t) {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    guard users?.pid != pid, app.value(kAXFrontmostAttribute) == true else { return }
    // Any window of the app will do; the focused one may belong to another process, as above.
    let windows = [app.element(kAXFocusedWindowAttribute)?.windowNumber, SkyLight.topWindow(of: pid)]
    guard let window = windows.compactMap({ $0 }).first(where: { SkyLight.owner(of: $0) == pid })
    else { return }
    SkyLight.activate(window: window, false)
  }

  /// Puts an app in front, with one window of it and no other, as when the user clicks on that window.
  /// When `window` is nil, prefers the app's focused window, then `fallback` (remembered across Space changes),
  /// then its on-screen top content window. With `only` it is this window or none.
  static func bringForward(_ pid: pid_t, _ window: CGWindowID?, fallback: CGWindowID? = nil, only: Bool = false) {
    // What was on top may have been a bubble with a suggestion or a fullscreen toolbar strip. Verify ownership and normalize.
    let normalize: (CGWindowID) -> CGWindowID? = {
      SkyLight.owner(of: $0) == pid ? SkyLight.resolveContentWindow($0, pid: pid) : nil
    }
    let wanted = window.flatMap(normalize)
    if only, wanted == nil { return }
    let remembered = fallback.flatMap(normalize)
    guard
      let window = wanted ?? SkyLight.focusedWindow(of: pid) ?? remembered ?? SkyLight.topWindow(of: pid)
    else {
      return
    }
    let wasInFront = users?.pid == pid
    SkyLight.bringForward(window: window)
    // The driver makes an app active without its window noticing, which then goes on looking as if it were not.
    if wasInFront { move(in: pid, to: window, again: true) } else { SkyLight.makeKey(window: window) }
    // An app that is in front already keeps its window where it is, and that may be behind another app's.
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    let windows: [AXUIElement] = app.value(kAXWindowsAttribute) ?? []
    // The user is taken to another Space only for a window they asked for.
    let own = windows.first { $0.windowNumber == window } ?? (only ? Focus.window(window, of: pid) : nil)
    own.map { _ = AXUIElementPerformAction($0, kAXRaiseAction as CFString) }
  }
}
