// A stand-in for the person at the keyboard: real key presses at a steady pace, and a log of what was taken from them.
//   user click <x> <y>             a real click at a point of the screen
//   user type <seconds> [keys/s]   types "0123456789" over and over; prints JSON when done or on SIGTERM:
//                                  typed: keys pressed; away: ms in which another app was in front; jumps: times the
//                                  pointer moved by itself; switches: which apps came to the front, and when
import AppKit

let args = CommandLine.arguments
let source = CGEventSource(stateID: .hidSystemState)

func front() -> String { NSWorkspace.shared.frontmostApplication?.bundleIdentifier ?? "none" }

switch args.dropFirst().first {
case "click":
  let at = CGPoint(x: Double(args[2])!, y: Double(args[3])!)
  for (type, rest) in [(CGEventType.mouseMoved, 0.15), (.leftMouseDown, 0.05), (.leftMouseUp, 0.05)] {
    CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: at, mouseButton: .left)?
      .post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: rest)
  }
case "type":
  let seconds = Double(args[2])!
  let pace = 1 / (args.count > 3 ? Double(args[3])! : 5)
  let digits: [CGKeyCode] = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25]
  let home = front()
  let start = CACurrentMediaTime()
  var typed = 0
  var away = 0.0
  var jumps = 0
  var switches: [[String: Any]] = []
  var last = home
  var pointer = CGEvent(source: nil)!.location
  var nextKey = start
  var before = start
  signal(SIGTERM, SIG_IGN)
  var stopped = false
  let stop = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  stop.setEventHandler { stopped = true }
  stop.resume()
  while !stopped, CACurrentMediaTime() - start < seconds {
    // The run loop is what keeps NSWorkspace's idea of the front app current.
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.01))
    let now = CACurrentMediaTime()
    let app = front()
    if app != home { away += now - before }
    before = now
    if app != last {
      switches.append(["ms": Int((now - start) * 1000), "app": app])
      last = app
    }
    let at = CGEvent(source: nil)!.location
    if hypot(at.x - pointer.x, at.y - pointer.y) > 1 { jumps += 1 }
    pointer = at
    if now >= nextKey {
      for down in [true, false] {
        CGEvent(keyboardEventSource: source, virtualKey: digits[typed % 10], keyDown: down)?
          .post(tap: .cghidEventTap)
      }
      typed += 1
      nextKey += pace
    }
  }
  let report: [String: Any] = [
    "home": home, "typed": typed, "away": Int(away * 1000), "jumps": jumps, "switches": switches,
  ]
  print(String(data: try JSONSerialization.data(withJSONObject: report, options: .sortedKeys), encoding: .utf8)!)
default:
  print("usage: user click <x> <y> | user type <seconds> [keys/s]")
  exit(64)
}
