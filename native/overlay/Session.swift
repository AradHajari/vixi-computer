// One window Vixi is using: its outline and cursor (a click-through panel exactly over it), its bar and its banner. The
// panels sit directly above that window in the window order, so anything covering the window covers them too.
import AppKit

/// What the window server says about a window. Reading it needs no permission.
struct WindowInfo {
  let id: UInt32
  let frame: NSRect
  /// Where anybody can see it. macOS says so of a transparent window too, and a border around that would be on the one behind.
  let onScreen: Bool
  let layer: Int
  let pid: Int32

  init?(_ id: UInt32) {
    guard
      let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?
        .first
    else { return nil }
    self.init(info)
  }

  init?(_ info: [String: Any]) {
    guard let id = info[kCGWindowNumber as String] as? UInt32,
      let box = info[kCGWindowBounds as String] as? NSDictionary,
      let rect = CGRect(dictionaryRepresentation: box), rect.width > 1, rect.height > 1
    else { return nil }
    self.id = id
    // Quartz measures down from the top of the primary display, AppKit up from its bottom.
    let top = NSScreen.screens.first?.frame.height ?? 0
    frame = NSRect(x: rect.minX, y: top - rect.maxY, width: rect.width, height: rect.height)
    let alpha = info[kCGWindowAlpha as String] as? Double ?? 1
    onScreen = info[kCGWindowIsOnscreen as String] as? Bool == true && alpha > 0.05
    layer = info[kCGWindowLayer as String] as? Int ?? 0
    pid = info[kCGWindowOwnerPID as String] as? Int32 ?? 0
  }
}

final class Session {
  let id: UInt32
  private(set) var state = OverlayState.active
  private let glass = QuietPanel(clicks: false)
  private let canvas = CALayer()
  private let outline: Outline
  private let cursor: Cursor
  private let bar = Bar()
  private let banner = Banner()
  private var app: String
  private var frame = NSRect.zero
  private var onScreen = false
  private var appearedAt = 0.0
  /// Smaller ones are popups at what the person types or points at. The bar would lie over the window behind.
  private static let smallest = CGSize(width: 160, height: 80)

  init(id: UInt32, app: String, strings: Strings) {
    self.id = id
    self.app = app
    outline = Outline(radius: Session.windowRadius)
    cursor = Cursor(scale: NSScreen.main?.backingScaleFactor ?? 2)
    // Measured from the top, like the window. Not the view's own layer: AppKit sets that one's orientation itself.
    canvas.isGeometryFlipped = true
    canvas.addSublayer(outline.layer)
    canvas.addSublayer(cursor.layer)
    let view = NSView()
    view.wantsLayer = true
    view.layer?.addSublayer(canvas)
    glass.contentView = view
    bar.onButton = { Event.button(window: id, action: $0).send() }
    banner.onContinue = { [weak self] in
      self?.banner.hide()
      Event.button(window: id, action: "handoff_continue").send()
    }
    apply(strings)
  }

  private static var windowRadius: CGFloat {
    ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 26 ? 16 : 10
  }

  func apply(_ strings: Strings) {
    cursor.strings = strings
    bar.show(state, strings: strings)
  }

  func set(_ state: OverlayState, app: String, strings: Strings) {
    if !app.isEmpty { self.app = app }
    self.state = state
    outline.show(state)
    if state != .active { cursor.hide() }
    bar.show(state, strings: strings)
  }

  /// Seconds until the pointer arrives, and whether that can be seen.
  func show(_ message: CursorMessage) -> (Double, Bool) {
    // Not while the user has the window, or Vixi was stopped.
    guard state == .active || state == .idle else { return (0, false) }
    // A panel that was just ordered in has not heard back from the window server yet.
    let new = CACurrentMediaTime() - appearedAt < 0.5
    return (cursor.show(message), onScreen && (new || glass.occlusionState.contains(.visible)))
  }

  func handoff(_ message: String?, strings: Strings) {
    guard let message else { return banner.hide() }
    banner.show(String(message.prefix(400)), app: app, strings: strings)
    if onScreen {
      banner.panel.level = bar.panel.level
      banner.panel.order(.above, relativeTo: bar.panel.windowNumber)
    }
  }

  func interactive(_ on: Bool) {
    bar.panel.ignoresMouseEvents = !on
    banner.panel.ignoresMouseEvents = !on
  }

  /// Follows the window. Returns true when it moved or changed size.
  func follow(_ info: WindowInfo) -> Bool {
    let isBigEnough =
      info.frame.width >= Self.smallest.width && info.frame.height >= Self.smallest.height
    let moved = info.frame != frame
    let appeared = info.onScreen && isBigEnough && !onScreen
    if moved {
      let resized = info.frame.size != frame.size
      frame = info.frame
      glass.setFrame(frame, display: false)
      if resized {
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        canvas.frame = CGRect(origin: .zero, size: frame.size)
        CATransaction.commit()
        outline.resize(frame.size)
        cursor.resize(frame.size)
      }
      bar.place(in: frame)
      banner.place(in: frame)
    }
    if appeared { appearedAt = CACurrentMediaTime() }
    if info.onScreen, isBigEnough {
      // Reading the whole window order costs more than reading one frame: not while the window is being dragged.
      if appeared || !moved { stack(above: info) }
      onScreen = true
    } else {
      hide()
    }
    return moved
  }

  /// Until the window is on the screen again.
  func hide() {
    guard onScreen else { return }
    cursor.hide()
    for panel in [glass, bar.panel, banner.panel] { panel.orderOut(nil) }
    onScreen = false
  }

  func close() {
    cursor.hide()
    bar.close()
    banner.panel.close()
    glass.close()
  }

  // MARK: Window order

  private var panels: [NSPanel] { [glass, bar.panel] + (banner.open ? [banner.panel] : []) }

  /// Keeps the panels right above the window, or above the app's own sheets and popovers inside it.
  private func stack(above info: WindowInfo) {
    let ours = panels.map(\.windowNumber)
    let raw =
      CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], id) as? [[String: Any]] ?? []
    let above = raw.reversed().compactMap(WindowInfo.init)
    let sheets = above.filter { !ours.contains(Int($0.id)) }
      .prefix {
        $0.pid == info.pid && $0.layer == info.layer
          && info.frame.insetBy(dx: -8, dy: -8).contains($0.frame)
      }
    let order = [id] + sheets.map(\.id)
    let wanted = order.map(Int.init) + ours
    guard Array(([Int(id)] + above.map { Int($0.id) }).prefix(wanted.count)) != wanted else {
      return
    }
    var below = Int(order[order.count - 1])
    for panel in panels {
      panel.level = NSWindow.Level(info.layer)
      panel.order(.above, relativeTo: below)
      below = panel.windowNumber
    }
  }
}
