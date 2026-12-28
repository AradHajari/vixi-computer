// A document of an app of its own, for the check of a shortcut right after a text that was set. It is the same binary, started
// with `--document`.
import AppKit

final class Document: NSDocument {
  private let text = NSTextView(frame: NSRect(x: 0, y: 0, width: 500, height: 300))
  override class var autosavesInPlace: Bool { true }
  override func data(ofType: String) throws -> Data { Data(text.string.utf8) }
  override func read(from data: Data, ofType: String) throws { text.string = String(decoding: data, as: UTF8.self) }

  override func makeWindowControllers() {
    let window = NSWindow(
      contentRect: NSRect(x: 300, y: 300, width: 500, height: 300), styleMask: [.titled, .closable], backing: .buffered,
      defer: false)
    text.isRichText = false
    text.allowsUndo = true
    window.contentView = text
    window.initialFirstResponder = text
    addWindowController(NSWindowController(window: window))
    let center = NotificationCenter.default
    center.addObserver(forName: NSText.didChangeNotification, object: text, queue: nil) { [weak self] _ in
      self?.updateChangeCount(.changeDone)
    }
    // As AppKit does itself whenever it cannot tell at once whether it may save: it asks elsewhere, and hears the answer on the
    // main thread. That is so for some time after macOS has started, and with files that are far away.
    center.addObserver(forName: .NSUndoManagerDidCloseUndoGroup, object: undoManager, queue: nil) { [weak self] _ in
      self?.performActivity(withSynchronousWaiting: false) { done in
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.004) { DispatchQueue.main.async(execute: done) }
      }
    }
  }

  static func run() -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    let bar = NSMenu(), item = NSMenuItem(), file = NSMenu(title: "File")
    bar.addItem(NSMenuItem())
    bar.addItem(item)
    item.submenu = file
    file.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
    app.mainMenu = bar
    let document = Document()
    DispatchQueue.main.async {
      document.makeWindowControllers()
      let window = document.windowControllers[0].window!
      window.orderFrontRegardless()
      FileHandle.standardOutput.write(Data("\(window.windowNumber)\n".utf8))
    }
    Thread.detachNewThread {
      while readLine() != nil {}
      exit(0)
    }
    app.run()
    exit(0)
  }
}
