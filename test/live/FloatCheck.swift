// The floating window: when it is there and when it is not, and what it looks like.
import AppKit
import ScreenCaptureKit

/// An agent at work in a window. It says so four times a second, as the daemon does, with a picture when one is wanted.
private final class Chat {
  let overlay: Overlay
  private let window: Subject
  /// What it says in place of what is true of the window.
  var says: [String: Any] = [:]
  var picture: [String: Any] = [:]

  init(_ overlay: Overlay, _ window: Subject) {
    (self.overlay, self.window) = (overlay, window)
    takePicture()
  }

  /// The one it sends from now on.
  func takePicture() {
    picture = look(at: window, overlay).compactMapValues { $0 }.filter { ["data", "width", "corner"].contains($0.key) }
  }

  var wants: Bool { overlay.heard("float")?["wants"] as? Bool == true }
  var panel: CGWindowID? { overlay.floating }
  var isShown: Bool { panel != nil }

  func say() {
    var message: [String: Any] = [
      "op": "float", "chat": "check", "id": 1, "from": 1, "card": 1, "hasCard": true, "isWatched": false, "isLost": false,
      "view": "a", "kind": "window", "title": "Quarterly numbers", "at": 1000, "place": 1, "count": 1,
      "pid": window.pid, "windowId": window.id,
    ]
    if wants, !picture.isEmpty { message["picture"] = picture }
    overlay.say(message.merging(says) { $1 })
  }

  /// Works for some seconds, or until something is so. Says how long that took, or nothing if it never was.
  @discardableResult
  func work(_ seconds: Double, until isSo: () -> Bool = { false }) -> Double? {
    let start = CACurrentMediaTime()
    var said = 0.0
    while !isSo() {
      let now = CACurrentMediaTime()
      if now - start > seconds { return nil }
      if now - said >= 0.25 {
        said = now
        say()
      }
      pause(0.01)
    }
    return CACurrentMediaTime() - start
  }
}

/// The floating window alone, with nothing of what is behind it.
private func snapshot(_ panel: CGWindowID?) -> CGImage? {
  guard let panel else { return nil }
  var ids = [UnsafeRawPointer(bitPattern: UInt(panel))]
  return CGImage(
    windowListFromArrayScreenBounds: .null, windowArray: CFArrayCreate(nil, &ids, 1, nil)!, imageOption: [.bestResolution, .boundsIgnoreFraming])
}

/// Of what colour the dot next to the title is. The app's icon may have some of these colours too, but less.
private func dot(_ image: CGImage?) -> String {
  guard let image else { return "missing" }
  let bitmap = NSBitmapImageRep(cgImage: image)
  var (green, amber) = (0, 0)
  for y in 0..<Int(0.12 * Double(bitmap.pixelsHigh)) {
    for x in 0..<bitmap.pixelsWide {
      let color = bitmap.colorAt(x: x, y: y)!
      let (r, g, b) = (color.redComponent, color.greenComponent, color.blueComponent)
      if g > r + 0.2, g > b + 0.1 { green += 1 }
      if r > g + 0.1, g > b + 0.15 { amber += 1 }
    }
  }
  return max(green, amber) < 60 ? "missing" : green > amber ? "green" : "amber"
}

/// `ground` is put over the window to cover it, and taken away again.
func checkFloat(_ ground: NSWindow) {
  let place = ui { ground.frame }
  let cover = {
    ui {
      ground.setFrame(place, display: true)
      ground.orderFrontRegardless()
    }
  }
  let uncover = { ui { ground.orderOut(nil) } }
  ui { ground.level = .normal }
  let ms = { (seconds: Double?) in seconds.map { String(format: "%.0f ms", $0 * 1000) } ?? "never" }
  let window = Subject()
  let overlay = Overlay(["VIXI_COMPUTER_SHARED_FLOAT": "1"])
  overlay.use(window)
  uncover()
  window.does("raise")
  wait { overlay.panels(on: window).first.map { Desk.seen($0).isVisible } == true }
  let chat = Chat(overlay, window)

  check("floating: not while the window can be seen", chat.work(2.2) { chat.isShown } == nil && !chat.wants)
  let front = NSWorkspace.shared.frontmostApplication
  cover()
  var time = chat.work(4) { chat.isShown }
  check("floating: there \(ms(time)) after the window was covered", time.map { (1.4...3).contains($0) } == true)
  check("floating: the app in front stays there", NSWorkspace.shared.frontmostApplication == front)
  if #available(macOS 14, *), let panel = chat.panel {
    let image = run { try await screenshot(of: overlay.pid, in: Desk.seen(panel).frame) }
    check("floating: in recordings only with VIXI_COMPUTER_SHARED_FLOAT", !isEmpty(image) && !isEmpty(snapshot(panel)))
  }

  let isDark = ui { NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua }
  checkLooks(chat, isDark ? "dark" : "light")
  // The same in the other mode of macOS, in an overlay that takes it from its arguments.
  let other = Overlay(
    ["VIXI_COMPUTER_SHARED_FLOAT": "1"],
    isDark ? ["-NSRequiresAquaSystemAppearance", "YES"] : ["-AppleInterfaceStyle", "Dark"])
  let second = Chat(other, window)
  second.picture = chat.picture
  overlay.say(["op": "float", "chat": "check"])
  second.work(4) { second.isShown }
  checkLooks(second, isDark ? "light" : "dark")
  other.end()
  chat.work(4) { chat.isShown }
  checkPictures(chat, window)

  uncover()
  time = chat.work(2) { !chat.isShown }
  check("floating: gone \(ms(time)) after the window was uncovered", time.map { $0 < 0.8 } == true)
  cover()
  chat.work(4) { chat.isShown }
  let start = CACurrentMediaTime()
  let isGone = wait(4) { !chat.isShown }
  time = CACurrentMediaTime() - start
  check("floating: gone \(ms(time)) after the chat went quiet", isGone && (1.7...2.8).contains(time!))
  chat.work(4) { chat.isShown }
  overlay.say(["op": "float", "chat": "check"])
  check("floating: gone at once when the chat has nothing to show", wait(0.2) { !chat.isShown })

  checkTab(chat, window, cover: ground)
  cover()
  checkClicks(chat)
  overlay.end()
  checkUnshared(window)
  window.kill()
  uncover()
}

/// One to three cards, for somebody to look at, and the dot that says how it goes.
private func checkLooks(_ chat: Chat, _ appearance: String) {
  for cards in 1...3 {
    chat.says["count"] = cards
    chat.work(0.4)
    save(snapshot(chat.panel), as: "floating \(appearance) \(cards)")
  }
  let live = dot(snapshot(chat.panel))
  chat.says["isLost"] = true
  chat.work(0.4)
  let lost = snapshot(chat.panel)
  save(lost, as: "floating \(appearance) lost")
  check("floating: the dot is \(live), and \(dot(lost)) without new pictures", live == "green" && dot(lost) == "amber")
  chat.says = [:]
  chat.work(0.3)
}

private func checkPictures(_ chat: Chat, _ window: Subject) {
  let good = chat.picture
  chat.picture = ["data": "invalid"]
  let asks = chat.work(1) { !chat.wants } != nil
  chat.picture = good
  chat.work(0.5)
  check("floating: asks again for a picture that it cannot read, and stays", asks && chat.wants && chat.isShown)

  // Another reply, or another view, whose picture never comes. That of the one before goes, and never counts for it.
  for change in ["card": 2 as Any, "view": "b"] {
    chat.picture = [:]
    chat.says[change.key] = change.value
    let time = chat.work(4) { !chat.isShown }
    check("floating: the last picture is not for another \(change.key)", time.map { (1.5...2.8).contains($0) } == true)
    chat.picture = good
    chat.work(1) { chat.isShown }
    check("floating: … which has its own", chat.isShown)
    chat.says = [:]
    chat.work(0.5)
  }

  // Next to the picture there are 6 points on each side, and the header above.
  let size = { () -> CGSize in chat.panel.map { Desk.seen($0).frame.size } ?? .zero }
  window.does("size 240 180")
  pause(0.5)
  chat.takePicture()
  chat.work(0.5)
  save(snapshot(chat.panel), as: "floating small")
  check("floating: a small window is not made larger: \(size())", size() == CGSize(width: 252, height: 222))
  window.does("size 900 560")
  pause(0.5)
  chat.takePicture()
  chat.work(0.5)
  check("floating: a large one takes all there is: \(size())", size() == CGSize(width: 360, height: 259))
}

/// A tab is seen when a browser's window is in its place. That may be one of the user's: only its place is asked for.
private func checkTab(_ chat: Chat, _ window: Subject, cover: NSWindow) {
  window.does("hide")
  ui { cover.orderOut(nil) }
  pause(0.5)
  defer {
    window.does("show")
    chat.says = [:]
  }
  let web = Set(NSWorkspace.shared.urlsForApplications(toOpen: URL(string: "https://example.com")!).map(\.standardized))
  let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], 0) as? [[String: Any]] ?? []
  let frames = all.filter { $0[kCGWindowLayer as String] as? Int == 0 }.map {
    (app: $0[kCGWindowOwnerPID as String] as! pid_t, at: CGRect(dictionaryRepresentation: $0[kCGWindowBounds as String] as! NSDictionary)!)
  }
  let first = frames.indices.first { index in
    NSRunningApplication(processIdentifier: frames[index].app)?.bundleURL.map { web.contains($0.standardized) } == true
      && !frames[..<index].contains { $0.at.intersects(frames[index].at) }
  }
  guard let first else { return skip("floating: a tab: no browser's window is in front here") }
  let at = frames[first].at
  let say = { (at: CGRect) in
    chat.says = [
      "kind": "tab", "view": "t", "pid": NSNull(), "windowId": NSNull(), "bounds": [at.minX, at.minY, at.width, at.height],
    ]
  }
  say(at)
  check("floating: not for a tab while its browser can be seen", chat.work(3) { chat.isShown } == nil)
  ui {
    cover.setFrame(NSRect(x: at.minX, y: NSScreen.screens[0].frame.height - at.maxY, width: at.width, height: at.height), display: true)
    cover.orderFrontRegardless()
  }
  check("floating: for a tab whose browser is covered", chat.work(4) { chat.isShown } != nil)
  ui { cover.orderOut(nil) }
  check("floating: … until it can be seen again", chat.work(2) { !chat.isShown } != nil)
  say(at.offsetBy(dx: 40, dy: 0))
  check("floating: for a tab that is in another window than the one in front", chat.work(4) { chat.isShown } != nil)
}

private func checkClicks(_ chat: Chat) {
  guard AXIsProcessTrusted() else {
    return skip("floating: clicks: this terminal has no permission for Accessibility")
  }
  chat.work(4) { chat.isShown }
  check("floating: a click on the picture", press("Show it", in: chat.overlay))
  pause(0.1)
  check("floating: … asks for the real one", chat.overlay.heard("float_button")?["action"] as? String == "open")
  check("floating: … and is gone, so that it does not slide along to another Space", !chat.isShown)
  check("floating: … for longer than a Space slides", chat.work(1.2) { chat.isShown } == nil)
  check("floating: … and comes back when the real one did not come", chat.work(4) { chat.isShown } != nil)
  check("floating: a click on ×", press("Dismiss", in: chat.overlay))
  pause(0.1)
  check("floating: … hides it", chat.overlay.heard("float_button")?["action"] as? String == "close" && !chat.isShown)
}

/// As the user has it: nobody sees it in a recording, and it goes when one starts.
private func checkUnshared(_ window: Subject) {
  let overlay = Overlay()
  defer { overlay.end() }
  let chat = Chat(overlay, window)
  guard chat.work(4, until: { chat.isShown }) != nil, let panel = chat.panel else {
    return skip("floating: in a recording: the screen is shared or recorded already")
  }
  check("floating: it is in no picture of the screen", isEmpty(snapshot(panel)))
  if #available(macOS 14, *) {
    let image = run { try await screenshot(of: overlay.pid, in: Desk.seen(panel).frame) }
    check("floating: nor in one of ScreenCaptureKit", isEmpty(image))
  }
  let film = run { try await Film(of: [getpid()], reach: 5) }
  let time = chat.work(3) { !chat.isShown }
  run { await film.stop() }
  check("floating: gone once somebody records the screen", time != nil)
}

@available(macOS 14, *)
private func screenshot(of program: pid_t, in frame: CGRect) async throws -> CGImage {
  let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
  let how = SCStreamConfiguration()
  how.sourceRect = frame
  (how.width, how.height) = (Int(frame.width), Int(frame.height))
  // The user's pointer may rest there.
  how.showsCursor = false
  let filter = SCContentFilter(
    display: content.displays.first { $0.displayID == CGMainDisplayID() }!,
    including: content.applications.filter { $0.processID == program }, exceptingWindows: [])
  return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: how)
}
private func isEmpty(_ image: CGImage?) -> Bool {
  guard let image else { return true }
  let bitmap = NSBitmapImageRep(cgImage: image)
  return stride(from: 0, to: bitmap.pixelsWide, by: 8).allSatisfy { x in
    stride(from: 0, to: bitmap.pixelsHigh, by: 8).allSatisfy { bitmap.colorAt(x: x, y: $0)?.alphaComponent == 0 }
  }
}
