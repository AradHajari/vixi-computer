// The window that the check is about, in a program of its own, so that its app can be hidden, killed or in full screen like any
// other. It is the same binary, started with `--window`, and does what it reads, a line at a time.
import AppKit

final class Subject {
  private let process = Process()
  private let (input, output) = (Pipe(), Pipe())
  /// The window, and a popover on it.
  private(set) var id: CGWindowID = 0
  private(set) var popover: CGWindowID = 0
  var pid: pid_t { process.processIdentifier }

  init() {
    process.executableURL = Bundle.main.executableURL
    process.arguments = ["--window"]
    process.standardInput = input
    process.standardOutput = output
    try! process.run()
    let numbers = reply().split(separator: " ").compactMap { CGWindowID($0) }
    (id, popover) = (numbers[0], numbers[1])
  }

  /// Returns when it is done, though macOS may still be drawing it.
  func does(_ what: String) {
    input.fileHandleForWriting.write(Data("\(what)\n".utf8))
    _ = reply()
  }
  func kill() { Darwin.kill(pid, SIGKILL) }

  private func reply() -> String {
    String(decoding: output.fileHandleForReading.availableData, as: UTF8.self).trimmingCharacters(in: .newlines)
  }

  // MARK: In the other program

  static let frame = NSRect(x: 220, y: 200, width: 900, height: 560)

  static func run() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let window = NSWindow(
      contentRect: frame, styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    window.setFrame(frame, display: false)
    window.isReleasedWhenClosed = false
    window.title = "Check"
    window.backgroundColor = .white
    window.collectionBehavior = .fullScreenPrimary
    /// Of its own: green, and in every picture.
    let popover = part(NSRect(x: 260, y: 280, width: 200, height: 80), .init(srgbRed: 0, green: 1, blue: 0, alpha: 1))
    window.addChildWindow(popover, ordered: .above)
    /// Another document of the same app, right over it: red, and in no picture.
    let secret = part(NSRect(x: 420, y: 340, width: 300, height: 160), .init(srgbRed: 1, green: 0, blue: 0, alpha: 1))
    let sheet = part(NSRect(x: 0, y: 0, width: 400, height: 200), .lightGray)
    /// Goes to full screen, and so to a Space of its own. macOS lets only windows of the same app onto that.
    let stage = NSWindow(
      contentRect: frame.insetBy(dx: 150, dy: 80), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    stage.isReleasedWhenClosed = false
    stage.title = "Another Space"
    stage.backgroundColor = .black
    stage.collectionBehavior = .fullScreenPrimary

    func run(_ words: [String]) {
      let numbers = words.dropFirst().compactMap(Double.init)
      switch words[0] {
      case "raise": window.orderFrontRegardless()
      case "cover": secret.orderFrontRegardless()
      case "uncover": secret.orderOut(nil)
      case "move": window.setFrameOrigin(NSPoint(x: numbers[0], y: numbers[1]))
      case "size": window.setFrame(NSRect(x: window.frame.minX, y: window.frame.minY, width: numbers[0], height: numbers[1]), display: true)
      // The popover reaches over the left edge, or with less than 0 over the right one. 100 points of it stay on the window.
      case "reach":
        let (reach, frame) = (abs(numbers[0]), window.frame)
        let x = numbers[0] > 0 ? frame.minX - reach : frame.maxX - 100
        popover.setFrame(NSRect(x: x, y: 280, width: reach + 100, height: 80), display: true)
      case "popover": popover.setFrame(NSRect(x: 260, y: 280, width: 200, height: 80), display: true)
      // It goes to the other document and further up. It is there only as long as it is not this window's.
      case "lend":
        window.removeChildWindow(popover)
        popover.setFrameOrigin(NSPoint(x: 260, y: 600))
        secret.addChildWindow(popover, ordered: .above)
      case "return":
        secret.removeChildWindow(popover)
        popover.setFrameOrigin(NSPoint(x: 260, y: 280))
        window.addChildWindow(popover, ordered: .above)
      // Nothing of it is left but the title bar.
      case "hollow": (window.isOpaque, window.backgroundColor) = (false, .clear)
      case "minimize": window.miniaturize(nil)
      case "restore": window.deminiaturize(nil)
      case "hide": app.hide(nil)
      case "show": app.unhideWithoutActivation()
      case "full": window.toggleFullScreen(nil)
      case "toolbar":
        window.toolbar = NSToolbar()
        // In full screen too, where only such a window may lie over another.
        secret.collectionBehavior = [.fullScreenAuxiliary, .moveToActiveSpace]
      case "sheet": window.beginSheet(sheet)
      case "unsheet": window.endSheet(sheet)
      case "stage":
        stage.makeKeyAndOrderFront(nil)
        stage.toggleFullScreen(nil)
      case "unstage": stage.toggleFullScreen(nil)
      case "clean": stage.orderOut(nil)
      case "there":
        app.activate(ignoringOtherApps: true)
        stage.makeKeyAndOrderFront(nil)
      // Next to a window in full screen there is room only for one that says so.
      case "guest": window.collectionBehavior = .fullScreenAuxiliary
      case "everywhere": window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
      case "desktops": window.collectionBehavior = .canJoinAllSpaces
      case "somewhere": window.collectionBehavior = .fullScreenPrimary
      case "front":
        app.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
      // The title bar is not white then either.
      case "grey": (window.backgroundColor, window.appearance) = (.init(srgbRed: 0.6, green: 0.6, blue: 0.6, alpha: 1), .init(named: .darkAqua))
      case "white": (window.isOpaque, window.backgroundColor, window.appearance) = (true, .white, nil)
      case "clear": window.alphaValue = 0
      case "solid": window.alphaValue = 1
      case "space":
        Desk.move([window, popover].map { CGWindowID($0.windowNumber) }, to: UInt64(words[1])!)
      case "close": window.close()
      default: fatalError(words[0])
      }
    }
    let say = { (line: String) in FileHandle.standardOutput.write(Data("\(line)\n".utf8)) }
    DispatchQueue.main.async {
      window.orderFrontRegardless()
      say("\(window.windowNumber) \(popover.windowNumber)")
    }
    Thread.detachNewThread {
      while let line = readLine() {
        DispatchQueue.main.async {
          run(line.split(separator: " ").map(String.init))
          CATransaction.flush()
          say("done")
        }
      }
      exit(0)
    }
    app.run()
    exit(0)
  }

  private static func part(_ frame: NSRect, _ color: NSColor) -> NSWindow {
    let window = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.backgroundColor = color
    return window
  }
}
