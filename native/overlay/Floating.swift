// The floating window: the live picture of what an agent works in, for when the user can see neither its chat nor the real
// window. This file decides whether it shows and whose work; FloatingPanel.swift draws it.
import AppKit
import IOKit.pwr_mgt

/// What a session has to show, as it says itself four times a second while there is work.
struct FloatMessage: Decodable {
  struct Picture: Decodable {
    let data: String
    let corner: Double?
  }
  /// A process whose parents have the chat.
  let from: pid_t
  /// The chat is open somewhere, with its card in sight.
  let isWatched: Bool
  let view: String
  let kind: String
  let title: String
  let at: Double
  let place: Int
  let count: Int
  let isInFront: Bool?
  let pid: pid_t?
  let windowId: UInt32?
  let picture: Picture?
}

/// A picture that is ready to be drawn.
struct FloatPicture {
  let image: CGImage
  let corner: Double
  /// The size of the real thing, in pixels.
  let size: CGSize

  init?(_ picture: FloatMessage.Picture) {
    guard let data = Data(base64Encoded: picture.data),
      let source = CGImageSourceCreateWithData(data as CFData, nil),
      let facts = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = facts[kCGImagePropertyPixelWidth] as? Double,
      let height = facts[kCGImagePropertyPixelHeight] as? Double, width > 0, height > 0
    else { return nil }
    size = CGSize(width: width, height: height)
    let fitted = FloatingPanel.pictureSize(for: size)
    let options =
      [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceShouldCacheImmediately: true,
        // The pixels it takes on a display with two to the point.
        kCGImageSourceThumbnailMaxPixelSize: max(fitted.width, fitted.height) * 2,
      ] as [CFString: Any]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
    self.image = image
    corner = picture.corner ?? 0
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

  private let panel = FloatingPanel()
  private var chats: [String: Chat] = [:]
  private var current: String?
  private var timer: Timer?

  init() {
    panel.onAction = { [weak self] action in
      guard let self, let chat = self.current else { return }
      Event.floatButton(chat: chat, action: action).send()
      if action != "open" { self.hear(chat, nil, nil) }
    }
  }

  func apply(_ strings: Strings) { panel.strings = strings }

  /// Whether the window is this chat's, so that it needs pictures.
  @discardableResult
  func hear(_ id: String, _ message: FloatMessage?, _ picture: FloatPicture?) -> Bool {
    if let message {
      let before = chats[id]
      chats[id] = Chat(
        message: message, host: before == nil ? Self.host(of: message.from) : before!.host, heardAt: CACurrentMediaTime(),
        eligibleSince: before?.eligibleSince)
    } else {
      chats[id] = nil
    }
    check()
    guard let message, current == id else { return false }
    if let picture { panel.show(picture, message, on: message.windowId.flatMap(WindowInfo.init)?.frame) }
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
    let before = current
    if let mine = current.flatMap({ ready[$0] }), let newest, newest.value.message.at - mine.message.at < Self.pause {
      // It stays.
    } else {
      current = newest?.key
    }
    // The next one's first picture takes the place of this one, unless this one may not be seen any more.
    if current == nil || before.map({ ready[$0] == nil }) == true { panel.hide() }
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
    if message.isInFront == true || desk.isPresenting { return false }
    if let host = chat.host {
      if host == desk.front || message.isWatched && desk.isSeen({ $0.pid == host }) { return false }
    } else if message.isWatched {
      return false
    }
    return message.windowId.map { id in !desk.isSeen { $0.id == id } } ?? true
  }

  /// The app that has the chat: the nearest parent that is one with windows.
  private static func host(of process: pid_t) -> pid_t? {
    var pid = process
    while pid > 1 {
      if NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular { return pid }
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
    /// Ordinary windows from the front to the back. What lies above them all, such as the Dock, hides little.
    private let windows = ((CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]) ?? []).compactMap(WindowInfo.init).filter { $0.layer == 0 && $0.onScreen }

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
      guard let front,
        windows.contains(where: { window in window.pid == front && NSScreen.screens.contains { $0.frame == window.frame } })
      else { return false }
      var list: Unmanaged<CFDictionary>?
      guard IOPMCopyAssertionsByProcess(&list) == kIOReturnSuccess,
        let all = list?.takeRetainedValue() as? [NSNumber: [[String: Any]]]
      else { return false }
      return all.contains { pid, assertions in
        assertions.contains {
          let isDisplay = ($0[kIOPMAssertionTypeKey] as? String)?.contains("Display") == true
          return isDisplay && (pid.int32Value == front || $0["AssertionOnBehalfOfPID"] as? Int32 == front)
        }
      }
    }
  }
}
