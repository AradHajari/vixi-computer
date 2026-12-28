// vixi-overlay: draws Vixi's outline, cursor and controls over the windows an agent is using. It only draws: it has no
// permissions, sends no input, and takes its orders from the daemon that started it, over stdin.
import AppKit

final class Overlay: NSObject, NSApplicationDelegate {
  /// The window server tells what happens. For what it does not, and in case it does not tell: a small look at every frame
  /// while the user could see a window, and now and then at everything.
  private static let frame = 1.0 / 120
  private static let rest = 0.25
  /// How long to wait for a window to come back, as one does that goes full screen.
  private static let missingFor = 2.0

  private var strings = Strings()
  private var sessions: [UInt32: Session] = [:]
  private var missing: [UInt32: Double] = [:]
  private var timer: Timer?
  private var lookedAt = 0.0
  private var watched: Set<UInt32> = []
  private var isInteractive = true
  private let floating = Floating()

  func applicationDidFinishLaunching(_ notification: Notification) {
    WindowServer.listen { [weak self] window, change in
      guard let self else { return }
      guard let window else { return self.follow() }
      if let session = self.sessions[window] { return session.follow(change) }
      if let session = self.sessions.values.first(where: { $0.ours.contains(window) }) {
        if change == .surroundings || change == .gone { session.panelMoved() }
      } else {
        for session in self.sessions.values { session.follow(other: change) }
      }
    }
    let workspace = NSWorkspace.shared.notificationCenter
    for name in [
      NSWorkspace.activeSpaceDidChangeNotification, NSWorkspace.didActivateApplicationNotification,
    ] {
      workspace.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
        self?.follow()
        self?.floating.check()
      }
    }
    Thread.detachNewThread { [weak self] in
      while let line = readLine() {
        guard let command = Command.parse(line) else { continue }
        DispatchQueue.main.async { self?.run(command) }
      }
      // End of input: the daemon is gone, and so is the reason to be here.
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }

  private func run(_ command: Command) {
    switch command {
    case .strings(let strings):
      self.strings = strings
      for session in sessions.values { session.apply(strings) }
      floating.apply(strings)
    case .set(let window, let state, let app):
      let isNew = sessions[window] == nil
      let session = sessions[window] ?? begin(window, app: app)
      session.set(state, app: app, strings: strings)
      if isNew { session.open() }
    // Only `set` starts a session: a late cursor or banner must not bring back a window that Vixi has let go of.
    case .cursor(let window, let id, let message):
      let (time, visible) = sessions[window]?.show(message) ?? (0, false)
      if let id { Event.cursor(id: id, ms: Int((time * 1000).rounded()), visible: visible).send() }
    case .handoff(let window, let message):
      sessions[window]?.handoff(message, strings: strings)
    case .interactive(let on):
      isInteractive = on
      for session in sessions.values { session.interactive(on) }
      floating.interactive(on)
    case .remove(let window):
      close(window)
    case .float(let chat, let id, let message, let picture):
      let wants = floating.hear(chat, message, picture)
      if let id { Event.float(id: id, wants: wants).send() }
    }
  }

  private func begin(_ id: UInt32, app: String) -> Session {
    let session = Session(id: id, app: app, strings: strings)
    session.interactive(isInteractive)
    session.onFollowed = { [weak self] in
      self?.watch()
      self?.schedule()
    }
    sessions[id] = session
    watch()
    schedule()
    return session
  }

  private func close(_ id: UInt32) {
    missing[id] = nil
    sessions.removeValue(forKey: id)?.close()
    watch()
    schedule()
  }

  private func watch() {
    let all = Set(sessions.flatMap { [$0.key] + $0.value.ours + $0.value.around })
    guard all != watched else { return }
    watched = all
    WindowServer.watch(Array(all))
  }

  /// Looks at everything.
  private func follow() {
    let now = CACurrentMediaTime()
    lookedAt = now
    for (id, session) in sessions {
      session.follow(.surroundings)
      if session.isShown || !WindowServer.isClosed(id) {
        missing[id] = nil
      } else if now - (missing[id] ?? now) > Self.missingFor {
        close(id)
        Event.windowClosed(id).send()
      } else {
        missing[id] = missing[id] ?? now
      }
    }
    schedule()
  }

  private func look() {
    if CACurrentMediaTime() - lookedAt >= Self.rest { return follow() }
    for session in sessions.values where session.needsEveryFrame { session.look() }
    schedule()
  }

  /// Nothing runs without windows.
  private func schedule() {
    let interval =
      sessions.isEmpty ? nil : sessions.values.contains(where: \.needsEveryFrame) ? Self.frame : Self.rest
    guard timer?.timeInterval != interval else { return }
    timer?.invalidate()
    timer = interval.map { every in
      let timer = Timer(timeInterval: every, repeats: true) { [weak self] _ in self?.look() }
      timer.tolerance = every / 4
      RunLoop.main.add(timer, forMode: .common)
      return timer
    }
  }
}

signal(SIGPIPE, SIG_IGN)
let overlay = Overlay()
NSApplication.shared.setActivationPolicy(.accessory)
NSApplication.shared.delegate = overlay
NSApplication.shared.run()
