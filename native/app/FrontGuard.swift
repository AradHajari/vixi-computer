// Keeps the keyboard with the user. An app that an agent works in may put itself in front, most of all when it opens a window,
// and what the user types would go on there. It goes back behind the user's app at once. The user can still get to it: by a
// click, the app switcher, another Space or Spotlight. An app also takes the keyboard for a menu that it opens in the back.
// Without it the menu closes, so what the user types makes a detour then (KeyDetour.swift).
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

  /// How long an app that was asked for may take to come, after the click or the key that did so.
  private static let choiceTime = 1.0
  /// macOS does not say when an app takes the user's keys, so this asks. It costs 0.03 ms.
  private static let keyCheck = 0.01
  /// Whose panel Spotlight is, by version of macOS.
  private static let spotlight = ["com.apple.Spotlight", "com.apple.campo"]

  private var kept: [App] = []
  private var lifts = 0
  /// The app the user is in.
  private var users: NSRunningApplication?
  private var choseAt = Date.distantPast
  /// When the user last clicked on something that is not the app they are in.
  private var clickedAt = Date.distantPast
  /// The process that has their keys for a menu, and whether that is an agent's.
  private var taker: pid_t?
  private var isAgentsMenu = false
  private var detour: KeyDetour?
  private var held: NSEvent.ModifierFlags = []
  private var observers: [NSObjectProtocol] = []
  private var monitor: Any?
  private var timer: Timer?

  func keep(_ app: App) {
    if kept.isEmpty { start() }
    kept.append(app)
  }

  /// Returns the processes that nobody keeps back any more.
  func release(_ app: App) -> [pid_t] {
    kept.firstIndex(of: app).map { _ = kept.remove(at: $0) }
    if kept.isEmpty { stop() }
    // The same app may be kept by its process as well as by its name.
    return NSWorkspace.shared.runningApplications.filter { one in
      app.isSame(as: one) && !kept.contains { $0.isSame(as: one) }
    }.map(\.processIdentifier)
  }

  /// Whether an agent works in an app.
  nonisolated static func keeps(_ pid: pid_t) -> Bool {
    onMain { shared.keeps(pid) }
  }

  private func keeps(_ pid: pid_t) -> Bool {
    guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
    return kept.contains { $0.isSame(as: app) }
  }

  /// For a step that needs the front: until it is over, any app may have it.
  func lift() { lifts += 1 }

  /// With `staying` the app that came is meant to stay. macOS may say only later that it has come.
  func endLift(staying: Bool) {
    lifts = max(0, lifts - 1)
    if staying { choseAt = Date() }
    if let front = NSWorkspace.shared.frontmostApplication,
      staying || !kept.contains(where: { $0.isSame(as: front) })
    {
      users = front
    }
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
    monitor = NSEvent.addGlobalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .flagsChanged]
    ) { [unowned self] event in
      MainActor.assumeIsolated { saw(event) }
    }
    KeyDetour.learnShortcuts()
    timer = .scheduledTimer(withTimeInterval: Self.keyCheck, repeats: true) { [unowned self] _ in
      MainActor.assumeIsolated { keepKeys() }
    }
  }

  private func stop() {
    observers.forEach(NSWorkspace.shared.notificationCenter.removeObserver)
    observers = []
    monitor.map(NSEvent.removeMonitor)
    monitor = nil
    timer?.invalidate()
    timer = nil
    detour?.end()
    detour = nil
    taker = nil
    isAgentsMenu = false
    held = []
  }

  /// Sends the user's keys on to their app while a menu has them that an agent opened. One that the user opened may have them.
  private func keepKeys() {
    if case let now = SkyLight.keyTaker, now != taker {
      taker = now
      isAgentsMenu = now.map(isAgents) == true && -clickedAt.timeIntervalSinceNow > Self.choiceTime
    }
    if let taker, isAgentsMenu, lifts == 0 {
      if detour == nil || detour?.isDone == true || detour?.owner != taker {
        detour?.end()
        detour = KeyDetour(from: taker) { [unowned self] in users?.processIdentifier }
      }
    } else {
      detour?.end()
      detour = nil
    }
  }

  /// Whether a process is an app that an agent works in, or shows something for one that the user is not in: the menus in an
  /// Open or Save dialog are those of another process.
  private func isAgents(_ pid: pid_t) -> Bool {
    if keeps(pid) { return true }
    guard let app = Self.responsible?(pid), app != users?.processIdentifier else { return false }
    return keeps(app)
  }

  /// The app that a process works for.
  private static let responsible = dlsym(
    UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid"
  ).map { unsafeBitCast($0, to: (@convention(c) (pid_t) -> pid_t).self) }

  private func cameToFront(_ app: NSRunningApplication) {
    // The app switcher shows an app as Command comes up, before that key's event gets here.
    let isChosen =
      !held.isEmpty || -choseAt.timeIntervalSinceNow < Self.choiceTime || isSpotlightOpen
    held = []
    guard let users, users != app, !users.isTerminated, !isChosen, lifts == 0,
      kept.contains(where: { $0.isSame(as: app) })
    else { return users = app }
    // Keep synchronous AX IPC off the main thread so CGEventTaps never stall or time out.
    let targetPid = users.processIdentifier
    DispatchQueue.global(qos: .userInteractive).async {
      KeyWindow.bringForward(targetPid, nil)
    }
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
      clickedAt = Date()
      if event.type == .leftMouseDown { choseAt = clickedAt }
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
