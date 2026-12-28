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
  /// The panels are over all windows of this level, and not only right above the window: an app that raises its window would
  /// put it over them, and the display shows that before anybody is told. Only while no other window is over this one. The
  /// first to come over it is below the border for a frame, which is where that was already: nothing blinks.
  private var (isLifted, subLevel) = (false, Int32(0))
  /// What the panels lie on, the window or the topmost of its own sheets, and what else is over it.
  private var (base, others): (UInt32, [Order.Window])
  /// Every window of its level on its Space, for the window server to tell of them too.
  private(set) var around: [UInt32] = []
  /// Since another window was moved, whether that is being looked at, and whether there was more in the meantime.
  private var (othersMovedAt, isAskingOrder, isOrderOld) = (0.0, false, false)
  /// One question at a time, and what was told in the meantime.
  private var isAsking = false
  private var waiting: WindowServer.Change?
  private var isClosed = false
  /// How often it needs a look may be different now.
  var onFollowed: () -> Void = {}
  /// How opaque the window is when it rests, and how opaque it was last, and since when.
  private var (rest, alpha, alphaSince) = (Float(0), Float(0), 0.0)
  private var (appearedAt, changedAt, movedAt) = (0.0, 0.0, 0.0)
  /// One that has not moved for this long is not being dragged.
  private static let still = 0.3
  /// macOS takes a window to full screen or out of it in less time than this.
  private static let away = 2.0
  /// macOS and apps fade a window out in less time than this.
  private static let fade = 0.4
  /// Smaller ones are popups at what the person types or points at. The bar would lie over the window behind.
  private static let smallest = CGSize(width: 160, height: 80)

  init(id: UInt32, app: String, strings: Strings) {
    self.id = id
    (base, others) = (id, [])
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
      panel.collectionBehavior = Self.behavior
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

  /// A panel stays on the Space of its window when the user goes to another, and is taken to each Space of a window that is on
  /// several. One that joins all of them would also be with the full screen windows of other apps, where its window is not.
  private static let behavior: NSWindow.CollectionBehavior =
    [WindowServer.isKnown ? .managed : .moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]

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
  /// Control, nor when one is back from full screen. Only a look at every frame shows it. One that stays away has a look now
  /// and then, until something changes.
  var needsEveryFrame: Bool { isShown && isHere || CACurrentMediaTime() - changedAt < Self.away }
  func look() { if !isAsking { follow(.frame) } }

  /// Its windows, for the window server to tell of them too.
  var ours: [UInt32] { [glass, bar.panel, banner.panel].map { UInt32($0.windowNumber) } }
  /// One of them came to a Space or left it. If macOS did that, it may be the one that the user is in.
  func panelMoved() { if isShown { follow(.frame) } }

  /// Follows the window. It does not wait for the answer: while macOS takes a window to full screen that can take half a
  /// second, and the event that says so has to be heard.
  func follow(_ change: WindowServer.Change) {
    // The border is still there, or on the Space that the window has left, and goes without a question.
    if change == .gone { hide() }
    guard !isAsking else {
      waiting = max(waiting ?? change, change)
      return
    }
    isAsking = true
    let isResting = CACurrentMediaTime() - movedAt > Self.still
    let ours = panels.map { UInt32($0.windowNumber) }
    WindowServer.look(at: id, ours, withOrder: change != .frame && isResting) { [self] now in
      isAsking = false
      guard !isClosed else { return }
      let next = waiting
      waiting = nil
      // Also when only a panel is no longer where it belongs.
      let isAsBefore = isSettled && now.glances[id] == last && (!isShown || panels.allSatisfy { isThere($0, now) })
      // An answer from before the window went would bring the border back to where it is no longer.
      if next != .gone, change != .frame || !isAsBefore { follow(change, now) }
      if let next { follow(next) }
      onFollowed()
    }
  }

  /// Another window was raised, moved, opened or closed. A question of its own: the small look at every frame does not wait.
  func follow(other change: WindowServer.Change) {
    let now = CACurrentMediaTime()
    if change == .frame { othersMovedAt = now }
    guard isShown, isHere, now - movedAt > Self.still else { return }
    guard !isAskingOrder else { return isOrderOld = true }
    (isAskingOrder, isOrderOld) = (true, false)
    WindowServer.order(of: id) { [self] order in
      isAskingOrder = false
      if isShown, isSettled, isHere, order.all.contains(id) { stack(order, isRaised: false) { _ in true } }
      if isOrderOld { follow(other: .order) }
      onFollowed()
    }
  }

  /// At once: the first cursor comes right after.
  func open() {
    follow(.surroundings, WindowServer.look(at: id, panels.map { UInt32($0.windowNumber) }, withOrder: true))
  }

  private func follow(_ change: WindowServer.Change, _ look: Look) {
    if look.glances[id] != last { changedAt = CACurrentMediaTime() }
    last = look.glances[id]
    guard let now = last, isWhole(now, look.glances[UInt32(glass.windowNumber)]),
      case let spaces = look.spaces[id] ?? [], !spaces.isEmpty || !WindowServer.isKnown
    else {
      hide()
      isHere = last?.isIn == true
      return
    }
    isHere = look.isHere
    if now.frame != frame {
      movedAt = CACurrentMediaTime()
      if isLifted, !isFree(at: now.frame) { lift(false) }
      fit(now.frame)
    }
    cursor.scale = glass.backingScaleFactor
    cursor.barWidth = bar.panel.frame.width
    let areThere = panels.allSatisfy { isThere($0, look) }
    // The order of the windows comes with the answer. Asked for here, it could keep the overlay from hearing that macOS takes
    // the window to full screen: only when it is needed now, and otherwise not while the window is being dragged.
    if change == .order || !areThere || look.order != nil {
      stack(look.order ?? WindowServer.order(of: id, isHere: isHere), isRaised: change == .order) { isThere($0, look) }
    }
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

  private func isThere(_ panel: NSPanel, _ look: Look) -> Bool {
    let number = UInt32(panel.windowNumber)
    guard panel.alphaValue == 1, panel.isVisible else { return false }
    return !WindowServer.isKnown || look.glances[number]?.isIn == true && look.spaces[number] == look.spaces[id]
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
    changedAt = CACurrentMediaTime()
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

  /// Whether no other window is over it there, nor about to be: one that is being moved comes some way until it is heard of.
  private func isFree(at frame: NSRect) -> Bool {
    let margin = CACurrentMediaTime() - max(othersMovedAt, movedAt) < Self.still ? 80.0 : 0
    let place = frame.union(bar.panel.frame).insetBy(dx: -margin, dy: -margin)
    return !others.contains { $0.frame.intersects(place) }
  }

  private func lift(_ isFree: Bool) { isLifted = WindowServer.lift(panels, isFree, above: base, on: subLevel) && isFree }

  /// Puts the panels right above the window, or above its own sheets and popovers. One that is not there
  /// yet is not to be seen.
  private func stack(_ order: Order, isRaised: Bool, _ isThere: (NSPanel) -> Bool) {
    let (ours, level) = (panels.map(\.windowNumber), order.window?.layer ?? 0)
    let rest = order.above.filter { !ours.contains(Int($0.id)) }
    let sheets = rest.prefix { order.attached.contains($0.id) }
    let wanted = sheets.map { Int($0.id) } + ours
    let above = order.above.map { Int($0.id) }
    let isInOrder = isHere ? (isLifted ? above.filter(wanted.contains) : Array(above.prefix(wanted.count))) == wanted : !isRaised
    around = order.all
    base = sheets.last?.id ?? id
    others = rest.dropFirst(sheets.count).filter { $0.layer == level }
    let isFree = !order.all.isEmpty && isFree(at: frame)
    let its = order.subLevels[base] ?? 0
    let isAsBefore = isFree == isLifted && its == subLevel && isInOrder
    subLevel = its
    defer { if !isAsBefore { lift(isFree) } }
    var below = Int(base)
    for panel in panels {
      let isThere = isThere(panel)
      if !isThere {
        panel.alphaValue = 0
      }
      if !isThere || !isInOrder {
        panel.level = NSWindow.Level(level)
        panel.order(.above, relativeTo: below)
      }
      below = panel.windowNumber
    }
  }
}
