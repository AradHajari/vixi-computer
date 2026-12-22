// A stand-in for the person at the keyboard: real key presses and clicks, and a log of what was taken from them.
//   user click <x> <y>             a real click at a point of the screen
//   user sit <seconds> <keys/s> <report.json> [<pause>]
//                                  keeps a window of its own in front, types into it (0 keys/s: only watches), and
//                                  reports on time-out or SIGTERM: sent and landed keys; away: ms in which another app
//                                  was in front; jumps: times the pointer moved by itself; switches: who came to the
//                                  front, and when. With a pause it stops for so many seconds after every ten keys
//   user write <seconds> <file>    types the file's text the way a person does, with pauses, until it ends or time is up
//   user place <app> <title> <x> <y> <width> <height>    puts a window whose title contains <title> somewhere
import AppKit

let args = CommandLine.arguments
let source = CGEventSource(stateID: .hidSystemState)

func front() -> String { NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "none" }

func click(at point: CGPoint) {
  for (type, rest) in [(CGEventType.mouseMoved, 0.15), (.leftMouseDown, 0.05), (.leftMouseUp, 0.05)] {
    CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
      .post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: rest)
  }
}

@MainActor func sit(seconds: Double, pace: Double, pause: Double, report file: URL) {
  let app = NSApplication.shared
  app.setActivationPolicy(.regular)
  let window = NSWindow(
    contentRect: NSRect(x: 40, y: 60, width: 420, height: 240), styleMask: [.titled, .resizable],
    backing: .buffered, defer: false)
  window.title = "My notes"
  let page = NSTextView(frame: window.contentLayoutRect)
  page.font = .systemFont(ofSize: 14)
  window.contentView = page
  window.orderFrontRegardless()
  window.makeFirstResponder(page)
  // The way a person comes to the front: macOS lets no program do that by itself.
  app.finishLaunching()
  while !app.isActive {
    click(at: CGPoint(x: window.frame.midX, y: NSScreen.screens[0].frame.maxY - window.frame.midY))
    let soon = Date(timeIntervalSinceNow: 0.3)
    while let event = app.nextEvent(matching: .any, until: soon, inMode: .default, dequeue: true) {
      app.sendEvent(event)
    }
  }

  let start = CACurrentMediaTime()
  var (sent, away, jumps) = (0, 0.0, 0)
  var switches: [[String: Any]] = []
  var (last, pointer) = (front(), CGEvent(source: nil)!.location)
  var (before, nextKey) = (start, start + 1)
  signal(SIGTERM, SIG_IGN)
  let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  let finish = {
    // The last key may still be on its way.
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.2))
    let result: [String: Any] = [
      "seconds": Int(CACurrentMediaTime() - start), "sent": sent, "landed": page.string.count,
      "away": Int(away * 1000), "jumps": jumps, "switches": switches,
    ]
    try! JSONSerialization.data(withJSONObject: result, options: .sortedKeys).write(to: file)
    exit(0)
  }
  stop.setEventHandler(handler: finish)
  stop.resume()
  let digits: [CGKeyCode] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25]
  Timer.scheduledTimer(withTimeInterval: 0.01, repeats: true) { _ in
    let now = CACurrentMediaTime()
    let name = front()
    if !app.isActive { away += now - before }
    before = now
    if name != last { switches.append(["ms": Int((now - start) * 1000), "app": name]) }
    last = name
    let at = CGEvent(source: nil)!.location
    if hypot(at.x - pointer.x, at.y - pointer.y) > 1 { jumps += 1 }
    pointer = at
    if pace > 0, now >= nextKey {
      for down in [true, false] {
        CGEvent(keyboardEventSource: source, virtualKey: digits[sent % 10], keyDown: down)?.post(tap: .cghidEventTap)
      }
      sent += 1
      nextKey += 1 / pace + (sent % 10 == 0 ? pause : 0)
    }
    if now - start > seconds { finish() }
  }
  app.run()
  withExtendedLifetime(stop) {}
}

switch args.dropFirst().first {
case "click":
  click(at: CGPoint(x: Double(args[2])!, y: Double(args[3])!))
case "sit":
  MainActor.assumeIsolated {
    let pause = args.count > 5 ? Double(args[5])! : 0
    sit(
      seconds: Double(args[2])!, pace: Double(args[3])!, pause: pause,
      report: URL(fileURLWithPath: args[4]))
  }
case "write":
  let until = CACurrentMediaTime() + Double(args[2])!
  var last: Character = "\n"
  for character in try String(contentsOfFile: args[3], encoding: .utf8) where CACurrentMediaTime() < until {
    var unit = Array(String(character).utf16)
    for down in [true, false] {
      let key = CGEvent(keyboardEventSource: source, virtualKey: character == "\n" ? 36 : 0, keyDown: down)
      if character != "\n" { key?.keyboardSetUnicodeString(stringLength: unit.count, unicodeString: &unit) }
      key?.post(tap: .cghidEventTap)
    }
    let pause =
      switch character {
      case "\n": last == "\n" ? 4.0...14.0 : 0.3...0.8  // the next paragraph needs a thought
      case ".": 0.6...2.4
      case " ": 0.08...0.3
      default: 0.05...0.16
      }
    last = character
    Thread.sleep(forTimeInterval: .random(in: pause))
  }
case "place":
  let numbers = args[4...7].compactMap { Double($0) }
  var origin = CGPoint(x: numbers[0], y: numbers[1])
  var size = CGSize(width: numbers[2], height: numbers[3])
  func read(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(element, name as CFString, &value)
    return value
  }
  for app in NSWorkspace.shared.runningApplications where app.localizedName == args[2] {
    let windows = read(AXUIElementCreateApplication(app.processIdentifier), kAXWindowsAttribute) as? [AXUIElement]
    for window in windows ?? [] where (read(window, kAXTitleAttribute) as? String ?? "").contains(args[3]) {
      // Size, place, size: a window near the edge may refuse a size until it has moved.
      for _ in 0..<2 {
        AXUIElementSetAttributeValue(window, kAXPositionAttribute as CFString, AXValueCreate(.cgPoint, &origin)!)
        AXUIElementSetAttributeValue(window, kAXSizeAttribute as CFString, AXValueCreate(.cgSize, &size)!)
      }
      exit(0)
    }
  }
  print("no window \"\(args[3])\" in \(args[2])")
  exit(1)
default:
  print("usage: user click <x> <y> | sit <seconds> <keys/s> <report.json> [<pause>] | write <seconds> <file> | place <app> <title> <x> <y> <w> <h>")
  exit(64)
}
