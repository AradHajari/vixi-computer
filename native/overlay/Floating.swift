// The floating window: the live picture of what an agent works in, for when the user can see neither its chat nor the real
// window. This file decides whether it shows and whose work; FloatingPanel.swift draws it.
import AppKit
import IOKit.pwr_mgt

/// What a session has to show, as it goes on saying itself while there is work.
struct FloatMessage: Decodable {
  struct Picture: Decodable {
    let data: String
    let width: Double?
    let corner: Double?
  }
  /// The app with the chat has started this process, or one that did.
  let from: pid_t
  /// The reply it belongs to.
  let card: Int
  /// The chat can have a card, and somebody has it before them.
  let hasCard: Bool
  let isWatched: Bool
  let view: String
  let kind: String
  let title: String
  let at: Double
  let place: Int
  let count: Int
  /// There has been no new picture for a while, though there should be.
  let isLost: Bool
  /// Where the browser window is, from the top left of the main screen, if the tab is the one on top in it.
  let bounds: [Double]?
  let pid: pid_t?
  let windowId: UInt32?
  let picture: Picture?

  /// Whether another look at the screen could come out differently than for the last message.
  func isAbout(_ last: FloatMessage) -> Bool {
    view == last.view && isWatched == last.isWatched && windowId == last.windowId && bounds == last.bounds
  }
}

/// A picture that is ready to be drawn.
struct FloatPicture {
  let image: CGImage
  /// Its size in the floating window, and there the radius of its corners.
  let size: CGSize
  let radius: Double

  init?(_ picture: FloatMessage.Picture) {
    guard let data = Data(base64Encoded: picture.data),
      let source = CGImageSourceCreateWithData(data as CFData, nil),
      let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = facts[kCGImagePropertyPixelWidth] as? Double,
      let height = facts[kCGImagePropertyPixelHeight] as? Double, width > 0, height > 0
    else { return nil }
    // Never larger than the real thing.
    let most = FloatingPanel.most
    let scale = min(most.width / width, most.height / height, (picture.width ?? width) / width)
    size = CGSize(width: (width * scale).rounded(), height: (height * scale).rounded())
    radius = (picture.corner ?? 0) * size.width
    let options =
      [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceShouldCacheImmediately: true,
        // The pixels it takes on a display with two to the point.
        kCGImageSourceThumbnailMaxPixelSize: max(size.width, size.height) * 2,
      ] as [CFString: Any]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    self.image = image
  }
}

final class Floating {
  private struct Chat {
    var message: FloatMessage
    let host: pid_t?
    var heardAt: Double
    var eligibleSince: Double?
  }

  /// One that is quiet for longer than this is gone.
  private static let quiet = 2.0
  /// The user may only be passing through on the way to another window.
  private static let settle = 1.5
  /// Of two agents at work the window stays with the one it has, unless that one has paused this long.
  private static let pause = 3000.0
  /// Most of a window is enough to follow what happens in it.
  private static let enough = 0.5
  /// For whoever records how Vixi works.
  static let mayBeShared = ProcessInfo.processInfo.environment["VIXI_COMPUTER_SHARED_FLOAT"] == "1"

  private let panel = FloatingPanel()
  private var chats: [String: Chat] = [:]
  /// Whose turn it is, and what there is a picture of: for a moment that may still be the one before.
  private var current: String?
  private var shown: (chat: String, card: Int, view: String, at: Double)?
  private var timer: Timer?

  init() {
    panel.onAction = { [weak self] action in
      guard let self, let (chat, card, view, _) = self.shown else { return }
      Event.floatButton(chat: chat, card: card, view: view, action: action).send()
      if action == "open" { self.leave() } else { self.hear(chat, nil, nil) }
    }
  }

  /// The user is on the way to the real one. It is on every Space, so it would slide in with the one they go to.
  private func leave() {
    for id in chats.keys { chats[id]!.eligibleSince = nil }
    (current, shown) = (nil, nil)
    panel.hide()
  }

  func apply(_ strings: Strings) { panel.strings = strings }

  /// Off while real clicks are sent, so that one can never land on it.
  func interactive(_ on: Bool) { panel.isInteractive = on }

  /// Whether the window is this chat's, so that it needs pictures.
  @discardableResult
  func hear(_ id: String, _ message: FloatMessage?, _ picture: FloatPicture?) -> Bool {
    let last = chats[id]
    chats[id] = message.map {
      Chat(
        message: $0, host: last.map { $0.host } ?? Self.host(of: $0.from), heardAt: CACurrentMediaTime(),
        eligibleSince: last?.eligibleSince)
    }
    let isSame = message.flatMap { new in last.map { new.isAbout($0.message) } } ?? false
    // A picture never comes up on a screen that has just been locked or shared.
    if !isSame || picture != nil && Desk.isPrivate { check() }
    // A picture that cannot be read has to be sent again.
    guard let message, current == id, message.picture == nil || picture != nil else { return false }
    // The last one stays as long as it is of the same reply and view.
    if picture != nil || shown.map({ ($0.chat, $0.card, $0.view) == (id, message.card, message.view) }) == true {
      shown = (id, message.card, message.view, CACurrentMediaTime())
      panel.show(picture, message)
    }
    return true
  }

  /// Looks again at what the user can see.
  func check() {
    let now = CACurrentMediaTime()
    chats = chats.filter { now - $0.value.heardAt < Self.quiet }
    let desk = chats.isEmpty ? nil : Desk()
    for (id, chat) in chats {
      chats[id]!.eligibleSince = desk.map { isNeeded(chat, $0) } == true ? chat.eligibleSince ?? now : nil
    }
    let ready = chats.filter { now - ($0.value.eligibleSince ?? now) >= Self.settle }
    let newest = ready.max { $0.value.message.at < $1.value.message.at }
    // It stays with the one it has, unless that has paused.
    let mine = current.flatMap { ready[$0] }
    if mine == nil || newest!.value.message.at - mine!.message.at >= Self.pause { current = newest?.key }
    // The next one's first picture takes the place of this one, unless that takes long or this one may not be seen any more.
    if let last = shown, ready[last.chat] == nil || now - last.at > Self.quiet {
      shown = nil
      panel.hide()
    }
    schedule()
  }

  private func schedule() {
    guard chats.isEmpty != (timer == nil) else { return }
    timer?.invalidate()
    timer = nil
    guard !chats.isEmpty else { return }
    let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in self?.check() }
    timer.tolerance = 0.1
    RunLoop.main.add(timer, forMode: .common)
    self.timer = timer
  }

  private func isNeeded(_ chat: Chat, _ desk: Desk) -> Bool {
    let message = chat.message
    if Desk.isPrivate || desk.isPresenting { return false }
    if message.hasCard {
      if let host = chat.host {
        if host == desk.front || message.isWatched && desk.isSeen({ $0.pid == host }) { return false }
      } else if message.isWatched {
        return false
      }
    }
    if let id = message.windowId { return !desk.isSeen { $0.id == id } }
    if let bounds = message.bounds { return !desk.isBrowserSeen(at: bounds) }
    return true
  }

  /// The app that has the chat: the nearest parent that is one with windows.
  private static func host(of process: pid_t) -> pid_t? {
    parents(of: process) { NSRunningApplication(processIdentifier: $0)?.activationPolicy == .regular }
  }

  /// The first of a process and its parents that is meant.
  private static func parents(of process: pid_t, first isMeant: (pid_t) -> Bool) -> pid_t? {
    var pid = process
    while pid > 1 {
      if isMeant(pid) { return pid }
      var info = kinfo_proc()
      var size = MemoryLayout<kinfo_proc>.stride
      var name = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
      guard sysctl(&name, 4, &info, &size, nil, 0) == 0, size > 0 else { return nil }
      pid = info.kp_eproc.e_ppid
    }
    return nil
  }

  /// What is on the screens now.
  private struct Desk {
    let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
    /// Ordinary windows and modal panels, such as one to open a file, from the front to the back. What lies above them all,
    /// such as the Dock, hides little, and Vixi's own border lies over each window that it is on.
    private let windows = ((CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]) ?? []).compactMap(WindowInfo.init).filter {
        [0, Int(CGWindowLevelForKey(.modalPanelWindow))].contains($0.layer) && $0.onScreen && $0.pid != getpid()
          && $0.frame.width > 1 && $0.frame.height > 1
      }

    /// Nobody is there to look at it, or more people than the user are.
    static var isPrivate: Bool {
      let session = CGSessionCopyCurrentDictionary() as? [String: Any]
      let isThere = session?[kCGSessionOnConsoleKey as String] as? Bool == true
      let isLocked = session?["CGSSessionScreenIsLocked"] as? Bool == true
      return !isThere || isLocked || !Floating.mayBeShared && isWatched?() == true
    }
    /// Whether the screen is shared or recorded. There is no public way to ask.
    private static let isWatched = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "SLSIsScreenWatcherPresent").map {
      unsafeBitCast($0, to: (@convention(c) () -> Bool).self)
    }

    /// The browser does not say which of the Mac's windows it means, but it is one of an app for web pages, in the same place.
    func isBrowserSeen(at bounds: [Double]) -> Bool {
      guard bounds.count == 4, let top = NSScreen.screens.first?.frame.height else { return false }
      let place = NSRect(x: bounds[0], y: top - bounds[1] - bounds[3], width: bounds[2], height: bounds[3])
      let isThere = { (frame: NSRect) in
        abs(frame.minX - place.minX) <= 2 && abs(frame.maxX - place.maxX) <= 2
          && abs(frame.minY - place.minY) <= 2 && abs(frame.maxY - place.maxY) <= 2
      }
      return isSeen { window in
        isThere(window.frame)
          && NSRunningApplication(processIdentifier: window.pid)?.bundleURL.map { Self.browsers.contains($0.standardized) } == true
      }
    }
    private static let browsers = Set(
      NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "https://example.com")!).map(\.standardized))

    /// Whether enough of one of these windows is uncovered.
    func isSeen(_ isMeant: (WindowInfo) -> Bool) -> Bool {
      windows.indices.contains { isMeant(windows[$0]) && uncovered(at: $0) >= Floating.enough }
    }

    private func uncovered(at index: Int) -> Double {
      let frame = windows[index].frame
      let steps = 12
      var seen = 0
      for column in 0..<steps {
        for row in 0..<steps {
          let point = NSPoint(
            x: frame.minX + frame.width * (Double(column) + 0.5) / Double(steps),
            y: frame.minY + frame.height * (Double(row) + 0.5) / Double(steps))
          let isFree =
            NSScreen.screens.contains { $0.frame.contains(point) }
            && !windows[..<index].contains { $0.frame.contains(point) }
          if isFree { seen += 1 }
        }
      }
      return Double(seen) / Double(steps * steps)
    }

    /// The user watches or shows something on a whole screen: a film, slides, a call.
    var isPresenting: Bool {
      // A full-screen window ends below a notch.
      let isWhole = { (window: WindowInfo) in
        NSScreen.screens.contains {
          $0.frame.width == window.frame.width && $0.frame.contains(window.frame)
            && window.frame.height >= $0.frame.height - $0.safeAreaInsets.top
        }
      }
      guard let front, windows.contains(where: { $0.pid == front && isWhole($0) }) else { return false }
      var list: Unmanaged<CFDictionary>?
      guard IOPMCopyAssertionsByProcess(&list) == kIOReturnSuccess,
        let all = list?.takeRetainedValue() as? [NSNumber: [[String: Any]]]
      else { return false }
      return all.contains { pid, assertions in
        assertions.contains {
          let isDisplay = ($0[kIOPMAssertionTypeKey] as? String)?.contains("Display") == true
          // A browser has a process of its own for this.
          return isDisplay
            && ($0["AssertionOnBehalfOfPID"] as? Int32 == front || Floating.parents(of: pid.int32Value) { $0 == front } != nil)
        }
      }
    }
  }
}
