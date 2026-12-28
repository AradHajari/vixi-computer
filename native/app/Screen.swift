// Whose windows a picture of the whole screen would show. The driver lists normal windows and dialogs, and a password prompt of
// macOS is neither: it lies far above them.
import AppKit

enum Screen {
  /// Nil when macOS does not say. An icon in the menu bar shows nothing of its app, and password managers always have one.
  static var apps: Set<App>? {
    guard
      let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]]
    else { return nil }
    return Set(windows.filter(isSeen).compactMap(App.init))
  }

  struct App: Hashable {
    let id: String
    let name: String

    init?(_ window: [String: Any]) {
      guard let pid = window[kCGWindowOwnerPID as String] as? pid_t else { return nil }
      name = window[kCGWindowOwnerName as String] as? String ?? ""
      id = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? name
    }
  }

  private static func isSeen(_ window: [String: Any]) -> Bool {
    guard let box = window[kCGWindowBounds as String] as? NSDictionary,
      let frame = CGRect(dictionaryRepresentation: box)
    else { return true }
    let alpha = window[kCGWindowAlpha as String] as? Double ?? 1
    let layer = window[kCGWindowLayer as String] as? Int ?? 0
    let isIcon = layer == Int(CGWindowLevelForKey(.statusWindow)) && frame.height <= 40
    return alpha > 0 && frame.width > 1 && frame.height > 1 && !isIcon
  }
}
