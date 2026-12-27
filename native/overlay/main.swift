// vixi-overlay: draws Vixi's outline, cursor and controls over the windows an agent is using. It only draws: it has no
// permissions, sends no input, and takes its orders from the daemon that started it, over stdin.
import AppKit

final class Overlay: NSObject, NSApplicationDelegate {
  private static let restInterval = 0.1
  private static let trackInterval = 1.0 / 120
  /// How long to keep following closely after a window last moved, and how long to wait for one to appear, or to come back.
  private static let trackFor = 0.5
  private static let missingFor = 2.0

  private var strings = Strings()
  private var sessions: [UInt32: Session] = [:]
  private var missing: [UInt32: Double] = [:]
  private var timer: Timer?
  private var trackUntil = 0.0
  private var isInteractive = true
  private let floating = Floating()

  func applicationDidFinishLaunching(_ notification: Notification) {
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
      open(window, app: app).set(state, app: app, strings: strings)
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

  private func open(_ id: UInt32, app: String) -> Session {
    if let session = sessions[id] { return session }
    let session = Session(id: id, app: app, strings: strings)
    session.interactive(isInteractive)
    sessions[id] = session
    follow()
    return session
  }

  private func close(_ id: UInt32) {
    missing[id] = nil
    sessions.removeValue(forKey: id)?.close()
    schedule()
  }

  private func follow() {
    let now = CACurrentMediaTime()
    for (id, session) in sessions {
      if let info = WindowInfo(id) {
        missing[id] = nil
        if session.follow(info) { trackUntil = now + Self.trackFor }
      } else if now - (missing[id] ?? now) > Self.missingFor {
        close(id)
        Event.windowClosed(id).send()
      } else {
        session.hide()
        missing[id] = missing[id] ?? now
      }
    }
    schedule()
  }

  /// Checks ten times a second while windows rest, and at display rate while one moves. Nothing runs without windows.
  private func schedule() {
    let interval: Double? =
      sessions.isEmpty ? nil : CACurrentMediaTime() < trackUntil ? Self.trackInterval : Self.restInterval
    guard timer?.timeInterval != interval else { return }
    timer?.invalidate()
    timer = interval.map { every in
      let timer = Timer(timeInterval: every, repeats: true) { [weak self] _ in self?.follow() }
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
