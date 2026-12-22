// The app under test: a field, a password field, a button and a canvas that draws. To the file given as the first argument
// it writes one line for every mouse event on the canvas, every submit and every change of the password. On SIGUSR1 it
// replaces itself with a new process of the same id, as LibreOffice does the first time it starts.
import AppKit

signal(SIGUSR1) { _ in execv(CommandLine.unsafeArgv[0]!, CommandLine.unsafeArgv) }

let log = FileHandle(forWritingAtPath: CommandLine.arguments[1])!
log.seekToEndOfFile()
func note(_ line: String) { log.write(Data((line + "\n").utf8)) }

final class Canvas: NSView {
  private let path = NSBezierPath()
  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  private func at(_ event: NSEvent) -> NSPoint { convert(event.locationInWindow, from: nil) }
  private func log(_ name: String, _ event: NSEvent) {
    note("\(name) \(Int(at(event).x.rounded())) \(Int(at(event).y.rounded()))")
  }
  override func mouseDown(with event: NSEvent) {
    log("down", event)
    path.move(to: at(event))
  }
  override func mouseDragged(with event: NSEvent) {
    log("drag", event)
    path.line(to: at(event))
    needsDisplay = true
  }
  override func mouseUp(with event: NSEvent) { log("up", event) }
  override func draw(_ dirtyRect: NSRect) {
    NSColor.white.setFill()
    bounds.fill()
    path.lineWidth = 4
    path.stroke()
  }
}

final class Delegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
  let window = NSWindow(
    contentRect: NSRect(x: 300, y: 200, width: 500, height: 440),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)

  func applicationDidFinishLaunching(_: Notification) {
    let field = NSTextField(frame: NSRect(x: 10, y: 405, width: 180, height: 24))
    field.setAccessibilityLabel("Title")
    let password = NSSecureTextField(frame: NSRect(x: 200, y: 405, width: 110, height: 24))
    password.delegate = self
    field.nextKeyView = password
    let button = NSButton(title: "Submit", target: self, action: #selector(submit))
    button.frame = NSRect(x: 330, y: 400, width: 100, height: 32)
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 500, height: 390))
    for view in [field, password, button, canvas] { window.contentView?.addSubview(view) }
    window.title = "Canvas"
    window.orderFront(nil)
    note("ready")
  }
  @objc func submit() { note("submit") }
  func controlTextDidChange(_: Notification) { note("password") }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
