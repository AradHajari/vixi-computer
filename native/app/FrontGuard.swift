// Keeps the keyboard with the user. An app that an agent works in may put itself in front, most of all when it opens a window,
// and what the user types would go on there. It goes back behind the user's app at once. The user can still get to it: by a
// click, the app switcher, another Space or Spotlight.
import AppKit

@MainActor final class FrontGuard {
  static let shared = FrontGuard()

  /// Some apps have no identifier of their own.
  struct App: Decodable, Equatable {
    let id: String
    let pid: pid_t?

    func isSame(as app: NSRunningApplication) -> Bool {
      app.processIdentifier == pid || app.bundleIdentifier == id
    }
  }

  /// How long after a click or a key the app it asked for may take to come.
  private static let choiceTime = 1.0
  /// Whose panel Spotlight is, by version of macOS.
  private static let spotlight = ["com.apple.Spotlight", "com.apple.campo"]

  private var kept: [App] = []
  /// The app the user is in.
  private var users: NSRunningApplication?
  private var choseAt = Date.distantPast
  private var held: NSEvent.ModifierFlags = []
  private var observers: [NSObjectProtocol] = []
  private var monitor: Any?

  func keep(_ app: App) {
    if kept.isEmpty { start() }
    kept.append(app)
  }

  func release(_ app: App) {
    kept.firstIndex(of: app).map { _ = kept.remove(at: $0) }
    if kept.isEmpty { stop() }
    guard !kept.contains(app) else { return }
    let gone = NSWorkspace.shared.runningApplications.filter(app.isSame).map(\.processIdentifier)
    // An app that hangs must not keep the guard from its other work.
    DispatchQueue.global().async { gone.forEach(KeyWindow.release) }
  }

  private func start() {
    let workspace = NSWorkspace.shared
    users = workspace.frontmostApplication
    let observe = { (name: Notification.Name, then: @escaping @MainActor (Notification) -> Void) in
      workspace.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { note in
        MainActor.assumeIsolated { then(note) }
      }
    }
    observers = [
      observe(NSWorkspace.didActivateApplicationNotification) { [unowned self] note in
        let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        app.map(cameToFront)
      },
      observe(NSWorkspace.activeSpaceDidChangeNotification) { [unowned self] _ in choseAt = Date() },
    ]
    // Clicks and modifier keys only: what the user types is none of its business.
    monitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .flagsChanged]) {
      [unowned self] event in
      MainActor.assumeIsolated { saw(event) }
    }
  }

  private func stop() {
    observers.forEach(NSWorkspace.shared.notificationCenter.removeObserver)
    observers = []
    monitor.map(NSEvent.removeMonitor)
    monitor = nil
  }

  private func cameToFront(_ app: NSRunningApplication) {
    // The app switcher shows an app as Command comes up, before that key's event gets here.
    let isChosen =
      !held.isEmpty || -choseAt.timeIntervalSinceNow < Self.choiceTime || isSpotlightOpen
    held = []
    guard let users, users != app, !users.isTerminated, !isChosen,
      kept.contains(where: { $0.isSame(as: app) })
    else { return users = app }
    KeyWindow.bringForward(users.processIdentifier, nil)
  }

  /// Notices when the user asks for another app.
  private func saw(_ event: NSEvent) {
    if event.type == .flagsChanged {
      let now = event.modifierFlags.intersection([.command, .control])
      if !held.subtracting(now).isEmpty { choseAt = Date() }
      held = now
    } else if owner(at: NSEvent.mouseLocation) != users?.processIdentifier
      || users?.bundleIdentifier == "com.apple.finder"
    {
      choseAt = Date()
    }
  }

  /// It still is while the app that was picked there comes to the front.
  private var isSpotlightOpen: Bool {
    let pids = Self.spotlight.flatMap(NSRunningApplication.runningApplications).map(\.processIdentifier)
    return pids.contains { SkyLight.topWindow(of: $0) != nil }
  }

  private func owner(at point: CGPoint) -> pid_t? {
    let number = NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0)
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(max(number, 0)))
    return (info as? [[String: Any]])?.first?[kCGWindowOwnerPID as String] as? pid_t
  }
}
