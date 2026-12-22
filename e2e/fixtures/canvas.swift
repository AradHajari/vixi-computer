// The app under test: a window with a field, a password field, two buttons and a canvas that draws, and one that the app draws
// itself and says nothing about. To the file given as the first argument it writes one line for every mouse event on the
// canvas, every submit, every change of the password, every app that comes to the front, and all that the other window gets.
// The button "Front" puts it in front, as LibreOffice does by itself when it opens a document. The key M opens a menu in the
// other window and takes the user's keyboard for it, as the menus in macOS's own Save dialog do. Then the same key is typed as
// a person would. On SIGUSR1 it replaces itself with a new process of the same id, as LibreOffice does the first time it starts.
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
    // As slow as a paint program with a large brush, which must not cost it any of the moves.
    Thread.sleep(forTimeInterval: 0.02)
    path.lineWidth = 4
    path.stroke()
  }
}

/// Takes the user's keyboard from the app in front, or lets go of it.
func keyboard(take: Bool) {
  typealias Change = @convention(c) (UnsafeRawPointer, UInt32) -> Int32
  let library = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
  let change = dlsym(library, take ? "SLPSStealKeyFocus" : "SLPSReleaseKeyFocus")!
  var process: UInt64 = 0
  _ = unsafeBitCast(change, to: Change.self)(&process, 0)
}

/// Reads its input the way 3D programs and games do: every move of the mouse, and which modifiers are down from their own events.
final class Scene: NSView {
  private var held: NSEvent.ModifierFlags = []
  override var isFlipped: Bool { true }
  override var acceptsFirstResponder: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  private func log(_ name: String, _ event: NSEvent) {
    let at = convert(event.locationInWindow, from: nil)
    let shift = held.contains(.shift) ? "shift+" : ""
    note("\(shift)\(name) \(Int(at.x.rounded())) \(Int(at.y.rounded())) \(event.clickCount)")
  }
  override func flagsChanged(with event: NSEvent) { held = event.modifierFlags }
  override func keyDown(with event: NSEvent) {
    note("key \(held.contains(.shift) ? "shift+" : "")\(event.keyCode) \(event.characters ?? "")")
    if event.characters == "m" { openMenu() }
  }
  private func openMenu() {
    let menu = NSMenu()
    for title in ["Small", "Medium", "Large"] {
      menu.addItem(withTitle: title, action: #selector(choose), keyEquivalent: "").target = self
    }
    keyboard(take: true)
    let timer = Timer(timeInterval: 0.3, repeats: false) { _ in
      for down in [true, false] {
        CGEvent(keyboardEventSource: nil, virtualKey: 46, keyDown: down)?.post(tap: .cghidEventTap)
      }
      note(CGPreflightPostEventAccess() ? "typed m" : "may not type")
    }
    RunLoop.main.add(timer, forMode: .common)
    menu.popUp(positioning: nil, at: NSPoint(x: 100, y: 100), in: self)
    keyboard(take: false)
  }
  @objc private func choose(_ item: NSMenuItem) { note("chose \(item.title)") }
  override func mouseDown(with event: NSEvent) { log("left", event) }
  override func rightMouseDown(with event: NSEvent) { log("right", event) }
  override func mouseMoved(with event: NSEvent) {
    let at = convert(event.locationInWindow, from: nil)
    // It gets those over the app's other window too.
    if bounds.contains(at) { note("move \(Int(at.x.rounded())) \(Int(at.y.rounded()))") }
  }
  override func draw(_ dirtyRect: NSRect) {
    NSColor.darkGray.setFill()
    bounds.fill()
  }
}

final class Delegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
  let window = NSWindow(
    contentRect: NSRect(x: 300, y: 200, width: 500, height: 440),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)
  let other = NSWindow(
    contentRect: NSRect(x: 850, y: 200, width: 400, height: 300),
    styleMask: [.titled, .closable], backing: .buffered, defer: false)

  func applicationDidFinishLaunching(_: Notification) {
    let field = NSTextField(frame: NSRect(x: 10, y: 405, width: 180, height: 24))
    field.setAccessibilityLabel("Title")
    let password = NSSecureTextField(frame: NSRect(x: 200, y: 405, width: 110, height: 24))
    password.delegate = self
    field.nextKeyView = password
    let button = NSButton(title: "Submit", target: self, action: #selector(submit))
    button.frame = NSRect(x: 330, y: 400, width: 100, height: 32)
    let front = NSButton(title: "Front", target: self, action: #selector(comeForward))
    front.frame = NSRect(x: 425, y: 400, width: 70, height: 32)
    let canvas = Canvas(frame: NSRect(x: 0, y: 0, width: 500, height: 390))
    for view in [field, password, button, front, canvas] { window.contentView?.addSubview(view) }
    let scene = Scene(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
    other.contentView?.addSubview(scene)
    other.initialFirstResponder = scene
    other.acceptsMouseMovedEvents = true
    other.title = "Scene"
    other.orderFront(nil)
    window.title = "Canvas"
    window.orderFront(nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
    ) {
      let app = $0.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
      note("front \(app?.localizedName ?? "")")
    }
    note("ready")
  }
  @objc func submit() { note("submit") }
  @objc func comeForward() {
    NSApp.activate(ignoringOtherApps: true)
    window.makeKeyAndOrderFront(nil)
  }
  func controlTextDidChange(_: Notification) { note("password") }
}

let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
