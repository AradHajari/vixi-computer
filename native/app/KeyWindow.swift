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
    let window: CGWindowID?
  }

  /// Where the user's keys go. Nil while the app in front does not know yet that it is.
  static var place: Place? {
    guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier else { return nil }
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, Float(patience))
    guard app.value(kAXFrontmostAttribute) != false else { return nil }
    return Place(pid: pid, window: app.element(kAXFocusedWindowAttribute)?.windowNumber)
  }

  /// Whether the user's keys go where they went before, or to an app that they chose since and no agent works in. That takes
  /// a moment after a window has come to the front, and longer in an app that is busy.
  static func isBack(_ before: Place?) -> Bool {
    let deadline = Date(timeIntervalSinceNow: 1)
    repeat {
      if let now = place, now == before || now.pid != before?.pid && !FrontGuard.keeps(now.pid) {
        return true
      }
      Thread.sleep(forTimeInterval: 0.005)
    } while Date() < deadline
    return false
  }

  /// Gives an app's keyboard to one of its windows, without bringing either to the front. The app has to take itself for the
  /// active one: many drop the keys they get after the user has left them. A window that takes no keyboard, such as a palette,
  /// leaves it where it was. Returns whether there was anything to do. `again` does it in any case.
  @discardableResult
  static func move(in pid: pid_t, to window: CGWindowID, again: Bool = false) -> Bool {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    var focused: CGWindowID? { app.element(kAXFocusedWindowAttribute)?.windowNumber }
    var isActive: Bool { app.value(kAXFrontmostAttribute) ?? false }
    func wait(until isDone: () -> Bool) {
      let deadline = Date(timeIntervalSinceNow: patience)
      while !isDone(), Date() < deadline { Thread.sleep(forTimeInterval: 0.005) }
    }
    /// An app that is active already does not change its key window, and one that is busy sees only the last of the two.
    func activate(_ window: CGWindowID) {
      SkyLight.activate(window: window, false)
      wait { !isActive }
      SkyLight.activate(window: window, true)
      SkyLight.makeKey(window: window)
      wait { isActive && focused == window }
    }
    let before = focused
    let wasActive = isActive
    if before == window, wasActive, !again { return false }
    // To be told that it is not active lets its open panels take the keyboard back later, and they come up with that.
    if wasActive, !again {
      SkyLight.moveKeys(to: window)
      wait { focused == window }
      if focused == window { return true }
    }
    activate(window)
    // While text is suggested as one types, the focused window is one of another process.
    if let before, focused != window, SkyLight.owner(of: before) == pid { activate(before) }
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
  static func bringForward(_ pid: pid_t, _ window: CGWindowID?) {
    // What was on top may have been a bubble with a suggestion, gone since.
    let wanted = window.flatMap { SkyLight.owner(of: $0) == nil ? nil : $0 }
    guard let window = wanted ?? SkyLight.topWindow(of: pid) else { return }
    let wasInFront = users?.pid == pid
    SkyLight.bringForward(window: window)
    // The driver makes an app active without its window noticing, which then goes on looking as if it were not.
    if wasInFront { move(in: pid, to: window, again: true) } else { SkyLight.makeKey(window: window) }
    // An app that is in front already keeps its window where it is, and that may be behind another app's.
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    let windows: [AXUIElement] = app.value(kAXWindowsAttribute) ?? []
    let own = windows.first { $0.windowNumber == window }
    own.map { _ = AXUIElementPerformAction($0, kAXRaiseAction as CFString) }
  }
}
