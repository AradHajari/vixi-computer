// Checks the overlay, the live preview's pictures and the floating window with a real window: `npm run test:overlay`. It
// draws on the screen for about twenty seconds, so it is not part of `npm test`. The one rule above all: no border without
// its window. The pictures it leaves in the folder of its second argument are for somebody to look at.
import AppKit

private typealias Move = @convention(c) (Int32, CFArray, UInt64) -> Void
private typealias Displays = @convention(c) (Int32) -> Unmanaged<CFArray>?
private let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
private func symbol<T>(_ name: String, as type: T.Type) -> T { unsafeBitCast(dlsym(skyLight, name), to: type) }
private let connection = SkyLight.mainConnection!()

/// The Space in front, and another one, if there is one.
private let spaces: (here: UInt64, other: UInt64?) = {
  let displays = symbol("SLSCopyManagedDisplaySpaces", as: Displays.self)(connection)!.takeRetainedValue()
  let main = (displays as! [[String: Any]])[0]
  let id = { (space: Any?) in (space as! [String: Any])["id64"] as! UInt64 }
  let here = id(main["Current Space"])
  return (here, (main["Spaces"] as! [Any]).map(id).first { $0 != here })
}()

private var failures = 0
private func check(_ what: String, _ isRight: Bool) {
  print(isRight ? "ok  " : "FAIL", what)
  if !isRight { failures += 1 }
}
private func pause(_ seconds: Double) { Thread.sleep(forTimeInterval: seconds) }

/// The app's sources expect one.
let driver = Process()
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let window = NSWindow(
  contentRect: NSRect(x: 220, y: 160, width: 900, height: 560), styleMask: [.titled, .closable, .miniaturizable],
  backing: .buffered, defer: false)
window.isReleasedWhenClosed = false
window.title = "Check"
window.backgroundColor = .white
window.orderBack(nil)
/// Another document of the same app, right over it: red, and in no picture.
private let secret = NSWindow(
  contentRect: NSRect(x: 420, y: 300, width: 300, height: 160), styleMask: [.titled], backing: .buffered, defer: false)
secret.backgroundColor = NSColor(srgbRed: 1, green: 0, blue: 0, alpha: 1)
secret.order(.above, relativeTo: window.windowNumber)
/// A popover of its own: green, and in every picture.
private let popover = NSWindow(
  contentRect: NSRect(x: 260, y: 240, width: 200, height: 80), styleMask: [.borderless], backing: .buffered, defer: false)
popover.backgroundColor = NSColor(srgbRed: 0, green: 1, blue: 0, alpha: 1)
window.addChildWindow(popover, ordered: .above)

private let overlay = Process()
private let (input, output) = (Pipe(), Pipe())
overlay.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
overlay.standardInput = input
overlay.standardOutput = output
try! overlay.run()
private let id = CGWindowID(window.windowNumber)
private func say(_ message: [String: Any]) {
  input.fileHandleForWriting.write(try! JSONSerialization.data(withJSONObject: message) + Data([10]))
}
private func use() { say(["op": "set", "windowId": id, "state": "active", "app": "Check"]) }

/// What the overlay has said.
private final class Heard {
  private var events: [[String: Any]] = []
  private let lock = NSLock()

  init() {
    Thread.detachNewThread { [self] in
      while let line = readLine(from: output.fileHandleForReading) {
        guard let event = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
        lock.withLock { events.append(event) }
      }
    }
  }
  func last(_ kind: String) -> [String: Any]? {
    lock.withLock { events.last { $0["event"] as? String == kind } }
  }
  private var rest = Data()
  private func readLine(from file: FileHandle) -> Data? {
    while true {
      if let end = rest.firstIndex(of: 10) {
        defer { rest = Data(rest[(end + 1)...]) }
        return rest[..<end]
      }
      let more = file.availableData
      if more.isEmpty { return nil }
      rest += more
    }
  }
}

/// The longest that something of the overlay could be seen while the window could not.
private final class Watch {
  private var worst = 0.0
  private var since: Double?
  private var isOver = false
  private let lock = NSLock()

  init() {
    Thread.detachNewThread { [self] in
      while !lock.withLock({ isOver }) {
        let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
        let isThere = all.contains { $0[kCGWindowNumber as String] as? CGWindowID == id }
        let isDrawn = all.contains {
          $0[kCGWindowOwnerPID as String] as? pid_t == overlay.processIdentifier
            && $0[kCGWindowAlpha as String] as? Double ?? 1 > 0
        }
        let now = CACurrentMediaTime()
        since = isDrawn && !isThere ? since ?? now : nil
        lock.withLock { worst = max(worst, now - (since ?? now)) }
        usleep(2000)
      }
    }
  }
  func end() -> Double {
    lock.withLock {
      isOver = true
      return worst
    }
  }
}

private func look(_ hash: String? = nil, ms: Double = 0) -> [String: Any?] {
  let overlay = overlay.processIdentifier
  return Look.answer(Look.Request(pid: getpid(), windowId: id, overlay: overlay, hash: hash, sharp: false, ms: ms)) {
    false
  }
}
/// How many pixels of a picture are quite red, quite green, and of the colour of the border on its left edge.
private func colors(_ answer: [String: Any?]) -> (red: Int, green: Int, border: Bool) {
  // A picture has the colours of its display, and `colorAt` gives their bare numbers.
  guard let text = answer["data"] as? String,
    let bitmap = NSBitmapImageRep(data: Data(base64Encoded: text)!)?.converting(to: .sRGB, renderingIntent: .default)
  else { return (0, 0, false) }
  var (red, green) = (0, 0)
  for x in stride(from: 0, to: bitmap.pixelsWide, by: 8) {
    for y in stride(from: 0, to: bitmap.pixelsHigh, by: 8) {
      let color = bitmap.colorAt(x: x, y: y)!
      if color.redComponent > 0.85, color.greenComponent < 0.2, color.blueComponent < 0.15 { red += 1 }
      if color.greenComponent > 0.85, color.redComponent < 0.5, color.blueComponent < 0.5 { green += 1 }
    }
  }
  let edge = bitmap.colorAt(x: 2, y: bitmap.pixelsHigh / 2)!
  return (red, green, edge.redComponent > 0.7 && edge.greenComponent < 0.6)
}
private func checkPicture(_ place: String) {
  let answer = look()
  let seen = colors(answer)
  if let text = answer["data"] as? String {
    save(NSBitmapImageRep(data: Data(base64Encoded: text)!)?.cgImage, as: "\(place).png")
  }
  check("\(place): the border is in the picture", seen.border)
  check("\(place): the app's popover is in it", seen.green > 50)
  check("\(place): its other document is not", seen.red < 50)
}
/// Something of the overlay's on the screen, by its name.
private func panel(_ name: String) -> [String: Any]? {
  let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
  return all.first {
    $0[kCGWindowOwnerPID as String] as? pid_t == overlay.processIdentifier && $0[kCGWindowName as String] as? String == name
  }
}
private func save(_ image: CGImage?, as name: String) {
  guard let image, CommandLine.arguments.count > 2 else { return }
  let file = URL(fileURLWithPath: CommandLine.arguments[2]).appendingPathComponent(name)
  try? NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])!.write(to: file)
}
private func snapshot(_ panel: [String: Any]?) -> CGImage? {
  guard let number = panel?[kCGWindowNumber as String] as? UInt else { return nil }
  var ids = [UnsafeRawPointer(bitPattern: number)]
  let windows = CFArrayCreate(nil, &ids, 1, nil)!
  return CGImage(windowListFromArrayScreenBounds: .null, windowArray: windows, imageOption: [.bestResolution])
}

/// Says for some seconds, as the daemon does, what an agent is in, and whether its pictures are wanted at the end.
private func float(
  _ heard: Heard, for seconds: Double, count: Int = 1, _ picture: [String: Any?], isInFront: Bool? = nil
) -> Bool {
  let end = CACurrentMediaTime() + seconds
  while CACurrentMediaTime() < end {
    var message: [String: Any] = [
      "op": "float", "chat": "check", "id": 1, "from": 1, "isWatched": false, "view": "a", "kind": "window",
      "title": "Quarterly numbers", "at": 1000, "place": 1, "count": count, "pid": getpid(), "windowId": id,
    ]
    message["isInFront"] = isInFront
    if heard.last("float")?["wants"] as? Bool == true, let data = picture["data"] as? String {
      message["picture"] = ["data": data, "corner": picture["corner"] as? Double ?? 0]
    }
    say(message)
    pause(0.25)
  }
  return heard.last("float")?["wants"] as? Bool == true
}

private func press(_ label: String) -> Bool {
  func find(_ element: AXUIElement) -> AXUIElement? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, kAXDescriptionAttribute as CFString, &value)
    if value as? String == label { return element }
    AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
    return (value as? [AXUIElement])?.lazy.compactMap(find).first
  }
  let overlay = AXUIElementCreateApplication(overlay.processIdentifier)
  var windows: CFTypeRef?
  AXUIElementCopyAttributeValue(overlay, kAXWindowsAttribute as CFString, &windows)
  guard let element = (windows as? [AXUIElement])?.lazy.compactMap(find).first else { return false }
  return AXUIElementPerformAction(element, kAXPressAction as CFString) == .success
}

private func checkFloating(_ heard: Heard, _ picture: [String: Any?]) {
  let front = { NSWorkspace.shared.frontmostApplication?.processIdentifier }
  let name = "Vixi Preview"
  DispatchQueue.main.sync { window.orderFrontRegardless() }
  check("floating: not while the real window can be seen", !float(heard, for: 2.2, picture) && panel(name) == nil)
  DispatchQueue.main.sync { window.orderOut(nil) }
  let before = front()
  check("floating: not at once", !float(heard, for: 0.8, picture))
  check("floating: there when it cannot", float(heard, for: 2, count: 3, picture) && panel(name) != nil)
  check("floating: the app in front stays there", front() == before)
  save(snapshot(panel(name)), as: "floating.png")
  check("floating: not for a tab in front", !float(heard, for: 0.8, picture, isInFront: true) && panel(name) == nil)
  _ = float(heard, for: 2.2, picture)
  if AXIsProcessTrusted() {
    check("floating: a click on the picture", press("Show it"))
    pause(0.1)
    check("floating: … asks for the real one", heard.last("float_button")?["action"] as? String == "open")
    check("floating: a click on ×", press("Dismiss"))
    pause(0.1)
    check("floating: … hides it", heard.last("float_button")?["action"] as? String == "close" && panel(name) == nil)
    _ = float(heard, for: 2.2, picture)
  } else {
    print("skip clicks: no permission for Accessibility")
  }
  check("floating: there again", panel(name) != nil)
  pause(2.8)
  check("floating: gone when nobody says anything any more", panel(name) == nil)
}

private func move(to space: UInt64) {
  DispatchQueue.main.sync {
    let numbers = [id, CGWindowID(popover.windowNumber)] as CFArray
    symbol("SLSMoveWindowsToManagedSpace", as: Move.self)(connection, numbers, space)
  }
}

/// The overlay looks after its windows ten times a second.
private let tick = 0.2

Thread.detachNewThread {
  guard CGPreflightScreenCaptureAccess() else {
    print("FAIL no permission for Screen Recording")
    overlay.terminate()
    exit(1)
  }
  let heard = Heard()
  let watch = Watch()
  use()
  pause(0.6)
  checkPicture("here")
  if let other = spaces.other {
    move(to: other)
    pause(0.6)
    checkPicture("on another Space")
    say(["op": "remove", "windowId": id])
    pause(0.3)
    let start = Watch()
    use()
    pause(1)
    check("started on another Space: nothing is seen here", start.end() == 0)
    checkPicture("started on another Space")
    move(to: spaces.here)
    pause(0.6)
    checkPicture("back")
  } else {
    print("skip there is no other Space: add one in Mission Control")
  }
  DispatchQueue.main.sync { window.setFrameOrigin(NSPoint(x: 300, y: 200)) }
  pause(0.4)
  checkPicture("moved")
  check("another process's window is gone", Look.answer(
    Look.Request(pid: 1, windowId: id, overlay: nil, hash: nil, sharp: false, ms: 0)) { false }["gone"] != nil)
  // For the floating window: there is none of a window that is out.
  let picture = look()
  DispatchQueue.main.sync { window.orderOut(nil) }
  pause(0.6)
  let worst = watch.end()
  check("never a border without its window (\(Int(worst * 1000)) ms)", worst < tick)
  say(["op": "remove", "windowId": id])
  checkFloating(heard, picture)
  overlay.terminate()
  exit(failures == 0 ? 0 : 1)
}
app.run()
