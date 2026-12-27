// One window Vixi is using: its outline and cursor (a click-through panel exactly over it), its bar and its banner. The
// panels sit directly above that window in the window order, so anything covering the window covers them too.
import AppKit

final class Session {
  let id: UInt32
  private(set) var state = OverlayState.active
  private let glass = QuietPanel(clicks: false)
  private let canvas = CALayer()
  private let outline: Outline
  private let cursor = Cursor()
  private let bar = Bar()
  private let banner = Banner()
  private var app: String
  private var frame = NSRect.zero
  /// The panels are over it, on the screen or on a Space that the user is not in.
  private(set) var isShown = false
  /// The window is in, and on the Space that the user is in.
  private var isHere = false
  /// All is as it should be until something changes.
  private var isSettled = false
  private var last: Glance?
  private static let questions = DispatchQueue(label: "questions", qos: .userInteractive, attributes: .concurrent)
  /// One question at a time, and what was told in the meantime.
  private var isAsking = false
  private var waiting: WindowServer.Change?
  private var isClosed = false
  /// How often it needs a look may be different now.
  var onFollowed: () -> Void = {}
  /// How opaque the window is when it rests, and how opaque it was last, and since when.
  private var (rest, alpha, alphaSince) = (Float(0), Float(0), 0.0)
  private var (appearedAt, goneAt) = (0.0, 0.0)
  /// macOS takes a window to full screen or out of it in less time than this.
  private static let away = 2.0
  /// macOS and apps fade a window out in less time than this.
  private static let fade = 0.4
  /// Smaller ones are popups at what the person types or points at. The bar would lie over the window behind.
  private static let smallest = CGSize(width: 160, height: 80)

  init(id: UInt32, app: String, strings: Strings) {
    self.id = id
    self.app = app
    outline = Outline(radius: Session.windowRadius)
    // Measured from the top, like the window. Not the view's own layer: AppKit sets that one's orientation itself.
    canvas.isGeometryFlipped = true
    canvas.addSublayer(outline.layer)
    canvas.addSublayer(cursor.layer)
    let view = NSView()
    view.wantsLayer = true
    view.layer?.addSublayer(canvas)
    glass.contentView = view
    // How the live preview knows them (native/app/Look.swift).
    for panel in [glass, bar.panel, banner.panel] {
      panel.title = "vixi:\(id)"
      panel.collectionBehavior = Self.behavior(on: [])
    }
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

  /// A panel stays on the Space of its window when the user goes to another. One of another kind would go along.
  private static func behavior(on spaces: Set<UInt64>) -> NSWindow.CollectionBehavior {
    let place: NSWindow.CollectionBehavior =
      !WindowServer.isKnown ? .moveToActiveSpace : spaces.count > 1 ? .canJoinAllSpaces : .managed
    return [place, .fullScreenAuxiliary, .ignoresCycle]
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
    return (cursor.show(message), isShown && (new || glass.occlusionState.contains(.visible)))
  }

  func handoff(_ message: String?, strings: Strings) {
    guard let message else { return banner.hide() }
    banner.show(String(message.prefix(400)), app: app, strings: strings)
    follow(.surroundings)
  }

  func interactive(_ on: Bool) {
    bar.panel.ignoresMouseEvents = !on
    banner.panel.ignoresMouseEvents = !on
  }

  /// The window server does not tell when an app fades a window out, nor when macOS begins to minimize one or opens Mission
  /// Control, nor when one is back from full screen. Only a look at every frame shows it.
  var needsEveryFrame: Bool { isHere || !isSettled || CACurrentMediaTime() - goneAt < Self.away }
  func look() { if !isAsking { follow(.frame) } }

  /// Follows the window. It asks away from the main thread: while macOS takes a window to full screen an answer can take half
  /// a second, and the event that says so has to be heard.
  func follow(_ change: WindowServer.Change) {
    // The border is still on the Space that the window has left, and goes without a question.
    if change == .left { hide() }
    guard !isAsking else {
      if waiting != .order { waiting = change }
      return
    }
    isAsking = true
    Self.questions.async { [self, windows] in
      let now = WindowServer.glances(windows, isAside: true)
      DispatchQueue.main.async { [self] in
        isAsking = false
        guard !isClosed else { return }
        if change != .frame || !isSettled || now[id] != last { follow(change, now) }
        if let next = waiting {
          waiting = nil
          follow(next)
        }
        onFollowed()
      }
    }
  }

  /// At once: the first cursor comes right after.
  func open() { follow(.surroundings, WindowServer.glances(windows)) }

  /// The window and the border, of which the same moment counts.
  private var windows: [UInt32] { [id, UInt32(glass.windowNumber)] }

  private func follow(_ change: WindowServer.Change, _ glances: [UInt32: Glance]) {
    last = glances[id]
    // One question after the other: when the border is to go, it has to go now.
    guard let now = last, isWhole(now, glances[UInt32(glass.windowNumber)]),
      case let spaces = WindowServer.spaces(of: id), !spaces.isEmpty || !WindowServer.isKnown
    else {
      hide()
      isHere = last?.isIn == true
      return
    }
    isHere = WindowServer.isHere(id, on: spaces)
    if now.frame != frame { fit(now.frame) }
    cursor.scale = glass.backingScaleFactor
    let areThere = panels.allSatisfy { isThere($0, on: spaces) }
    // Reading the order of the windows costs more than reading one frame: not while the window is being dragged.
    if change != .frame || !areThere { stack(on: spaces, isRaised: change == .order) }
    // Now, not at the end of this turn: the window is where it is now, and what comes next asks the window server.
    CATransaction.flush()
    if !areThere {
      for panel in panels { WindowServer.take(panel, to: spaces) }
      // The only place where a panel becomes visible: it is where it belongs, and the window is still there.
      let isReady =
        WindowServer.spaces(of: id) == spaces && WindowServer.glance(id).map { $0.frame == frame && isWhole($0) } == true
      for panel in panels where isReady && WindowServer.holds(panel, on: spaces) { panel.alphaValue = 1 }
      CATransaction.flush()
    }
    if !isShown { appearedAt = CACurrentMediaTime() }
    isShown = glass.alphaValue == 1
    isSettled = panels.allSatisfy { $0.alphaValue == 1 }
  }

  private func isThere(_ panel: NSPanel, on spaces: Set<UInt64>) -> Bool {
    panel.alphaValue == 1 && WindowServer.holds(panel, on: spaces)
  }

  /// There, in its place and as opaque as ever. The border goes as soon as macOS or the app begins to put the window away.
  private func isWhole(_ now: Glance, _ glass: Glance? = nil) -> Bool {
    let time = CACurrentMediaTime()
    if now.alpha != alpha { (alpha, alphaSince) = (now.alpha, time) }
    if alpha > rest || time - alphaSince > Self.fade { rest = alpha }
    let isBigEnough = now.frame.width >= Self.smallest.width && now.frame.height >= Self.smallest.height
    // While the user goes to another Space, macOS draws the window and the border somewhere else, but both in the same place.
    let isTakenAlong = isShown && now.drawn == glass?.drawn
    return now.isIn && !now.isTaken && isBigEnough && alpha == rest && alpha > 0.05 && (now.isInPlace || isTakenAlong)
  }

  private func fit(_ now: NSRect) {
    let resized = now.size != frame.size
    frame = now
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

  /// Until the window is there again.
  private func hide() {
    // One that is only fading may stay as it is, and nothing tells.
    isSettled = alpha == rest
    isShown = false
    guard panels.contains(where: \.isVisible) else { return }
    goneAt = CACurrentMediaTime()
    WindowServer.takeOut(panels)
    for panel in panels {
      panel.alphaValue = 0
      panel.orderOut(nil)
    }
    CATransaction.flush()
    cursor.hide()
  }

  func close() {
    isClosed = true
    hide()
    bar.close()
    banner.panel.close()
    glass.close()
  }

  // MARK: Window order

  private var panels: [NSPanel] { [glass, bar.panel] + (banner.open ? [banner.panel] : []) }

  /// Puts the panels right above the window, or above the app's own sheets and popovers inside it. One that is not there
  /// yet is not to be seen.
  private func stack(on spaces: Set<UInt64>, isRaised: Bool) {
    let info = WindowInfo(id)
    let ours = panels.map(\.windowNumber)
    // There is a list from the front to the back only of the Space that the user is in.
    let raw = isHere ? CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], id) as? [[String: Any]] ?? [] : []
    let above = raw.reversed().compactMap(WindowInfo.init)
    let sheets = above.filter { !ours.contains(Int($0.id)) }
      .prefix {
        $0.pid == info?.pid && $0.layer == info?.layer && frame.insetBy(dx: -8, dy: -8).contains($0.frame)
      }
    let order = sheets.map { Int($0.id) } + ours
    let isInOrder = isHere ? above.prefix(order.count).map { Int($0.id) } == order : !isRaised
    var below = sheets.last.map { Int($0.id) } ?? Int(id)
    for panel in panels {
      let isThere = isThere(panel, on: spaces)
      if !isThere {
        panel.alphaValue = 0
        panel.collectionBehavior = Self.behavior(on: spaces)
      }
      if !isThere || !isInOrder {
        panel.level = NSWindow.Level(info?.layer ?? 0)
        panel.order(.above, relativeTo: below)
      }
      below = panel.windowNumber
    }
  }
}
