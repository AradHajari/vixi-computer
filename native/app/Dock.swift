// What the Dock does for an app that has no window to act on.
import AppKit

enum Dock {
  /// As a click on the app's icon, but behind the user's window: an app without a window opens one or brings one back.
  static func reopen(_ pid: pid_t) throws {
    guard let place = try running(pid).bundleURL else {
      throw PenError(code: "failed", message: "the app has no icon in the Dock")
    }
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.activates = false
    NSWorkspace.shared.openApplication(at: place, configuration: configuration)
  }

  /// Asks the app to quit. It may ask the user what to do with a document first.
  static func quit(_ pid: pid_t) throws {
    guard try running(pid).terminate() else {
      throw PenError(code: "failed", message: "the app cannot be asked to quit")
    }
  }

  private static func running(_ pid: pid_t) throws -> NSRunningApplication {
    guard let app = NSRunningApplication(processIdentifier: pid) else {
      throw PenError(code: "not_found", message: "the app is not running")
    }
    return app
  }
}
