// Checks the overlay and the live preview's pictures with a real window: `npm run test:overlay`. It shows a window for about
// ten seconds, so it is not part of `npm test`. The one rule above all: no border without its window.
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
private let input = Pipe()
overlay.executableURL = URL(fileURLWithPath: CommandLine.arguments[1])
overlay.standardInput = input
overlay.standardOutput = FileHandle.nullDevice
try! overlay.run()
private let id = CGWindowID(window.windowNumber)
private func say(_ message: [String: Any]) {
  input.fileHandleForWriting.write(try! JSONSerialization.data(withJSONObject: message) + Data([10]))
}
private func use() { say(["op": "set", "windowId": id, "state": "active", "app": "Check"]) }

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
  guard let text = answer["data"] as? String, let bitmap = NSBitmapImageRep(data: Data(base64Encoded: text)!) else {
    return (0, 0, false)
  }
  var (red, green) = (0, 0)
  for x in stride(from: 0, to: bitmap.pixelsWide, by: 8) {
    for y in stride(from: 0, to: bitmap.pixelsHigh, by: 8) {
      let color = bitmap.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
      if color.redComponent > 0.85, color.greenComponent < 0.2, color.blueComponent < 0.15 { red += 1 }
      if color.greenComponent > 0.85, color.redComponent < 0.5, color.blueComponent < 0.5 { green += 1 }
    }
  }
  let edge = bitmap.colorAt(x: 2, y: bitmap.pixelsHigh / 2)!.usingColorSpace(.sRGB)!
  return (red, green, edge.redComponent > 0.7 && edge.greenComponent < 0.6)
}
private func checkPicture(_ place: String) {
  let seen = colors(look())
  check("\(place): the border is in the picture", seen.border)
  check("\(place): the app's popover is in it", seen.green > 50)
  check("\(place): its other document is not", seen.red < 50)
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
  DispatchQueue.main.sync { window.orderOut(nil) }
  pause(0.6)
  let worst = watch.end()
  check("never a border without its window (\(Int(worst * 1000)) ms)", worst < tick)
  check("another process's window is gone", Look.answer(
    Look.Request(pid: 1, windowId: id, overlay: nil, hash: nil, sharp: false, ms: 0)) { false }["gone"] != nil)
  overlay.terminate()
  exit(failures == 0 ? 0 : 1)
}
app.run()
