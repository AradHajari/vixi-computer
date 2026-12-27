// How the floating window looks and feels: the card of the chat, small, in a corner of the screen. It never takes the
// keyboard from the user's window. The header moves it, and a click on the picture brings the real one to the front.
import AppKit

final class FloatingPanel: NSObject {
  /// The largest picture, and the least room for one.
  static let most = CGSize(width: 348, height: 300)
  private static let least = 208.0
  private static let header = 36.0
  /// Around the picture, so that the card's round corners cut nothing off it.
  private static let inset = 6.0
  /// How far the cards behind it look out at the top.
  private static let peek = 6.0
  private static let margin = 20.0
  private static let radius = 16.0
  private static let fade = 0.16
  /// The colours of the chat card's dot.
  private static let live = CGColor(srgbRed: 0.184, green: 0.749, blue: 0.502, alpha: 1)
  private static let lost = CGColor(srgbRed: 0.898, green: 0.647, blue: 0.239, alpha: 1)

  /// "open", "close" or "off".
  var onAction: (String) -> Void = { _ in }
  var strings = Strings() { didSet { write() } }
  var isInteractive = true { didSet { panel.ignoresMouseEvents = !isInteractive } }

  private let panel = QuietPanel(clicks: true)
  private let root = FlippedView()
  private let card = CardView(isBehind: false)
  private let behind = [CardView(isBehind: true), CardView(isBehind: true)]
  private let bar = DragView()
  private let icon = NSImageView()
  private let title = NSTextField(labelWithString: "")
  private let dot = NSView()
  private let count = NSTextField(labelWithString: "")
  private let close = CloseButton()
  private let picture = PictureView()
  private var isRight = UserDefaults.standard.object(forKey: "floatingRight") as? Bool ?? true
  private var isTop = UserDefaults.standard.bool(forKey: "floatingTop")
  /// The display it is on, and the one the user has dragged it to.
  private var screen: NSScreen?
  private var home: CGDirectDisplayID?
  /// From the mouse to its top left corner, while the user drags it.
  private var grip: CGSize?
  private var laid: (size: CGSize, cards: Int)?
  private var shownApp: pid_t?

  override init() {
    super.init()
    panel.title = "Vixi Preview"
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = root
    for view in behind.reversed() { root.addSubview(view) }
    root.addSubview(card)
    for view in [bar, picture] { card.addSubview(view) }
    for view in [icon, title, dot, count, close] { bar.addSubview(view) }
    // Unlike the rest of the screen, it is only for the user: a call or a recording has it at most until it is noticed.
    panel.sharingType = Floating.mayBeShared ? .readOnly : .none
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 3
    title.font = .systemFont(ofSize: 12.5, weight: .medium)
    title.lineBreakMode = .byTruncatingTail
    count.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
    count.textColor = .secondaryLabelColor
    icon.contentTintColor = .secondaryLabelColor
    icon.imageScaling = .scaleProportionallyUpOrDown
    icon.setAccessibilityElement(false)
    close.onClick = { [weak self] in self?.onAction("close") }
    picture.onClick = { [weak self] in self?.onAction("open") }
    bar.onGrab = { [weak self] in self?.grab() }
    bar.onMove = { [weak self] in self?.move() }
    bar.onDrop = { [weak self] in self?.snap() }
    card.menu = NSMenu()
    write()
    NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
    ) { [weak self] _ in self?.land() }
  }

  private func write() {
    card.menu?.items = [("open", strings.show), ("close", strings.dismiss), ("off", strings.floatOff)].map {
      let item = NSMenuItem(title: $1, action: #selector(chosen), keyEquivalent: "")
      item.target = self
      item.representedObject = $0
      return item
    }
    picture.toolTip = strings.show
    close.toolTip = strings.dismiss
    close.setAccessibilityLabel(strings.dismiss)
    label()
    place()
  }
  private func label() { picture.setAccessibilityLabel("\(strings.show): \(title.stringValue)") }

  @objc private func chosen(_ item: NSMenuItem) { onAction(item.representedObject as! String) }

  /// Without a picture the one it has is still right.
  func show(_ picture: FloatPicture?, _ message: FloatMessage) {
    let isNew = !panel.isVisible
    if isNew { screen = pick() }
    if message.pid != shownApp || icon.image == nil {
      shownApp = message.pid
      icon.image =
        message.pid.flatMap { NSRunningApplication(processIdentifier: $0)?.icon }
        ?? NSImage(
          systemSymbolName: message.kind == "tab" ? "globe" : "display",
          accessibilityDescription: nil)
    }
    let number = message.count > 1 ? "\(message.place)/\(message.count)" : ""
    let isRenamed = title.stringValue != message.title || count.stringValue != number
    (title.stringValue, count.stringValue) = (message.title, number)
    if isRenamed { label() }
    dot.layer?.backgroundColor = message.isLost ? Self.lost : Self.live
    if let picture { self.picture.show(picture) }
    lay(out: self.picture.size, cards: min(max(message.count, 1), 3))
    if isRenamed { place() }
    guard isNew else { return }
    panel.alphaValue = 0
    panel.orderFrontRegardless()
    NSAnimationContext.runAnimationGroup {
      $0.duration = Brand.reducedMotion ? 0 : Self.fade
      panel.animator().alphaValue = 1
    }
  }

  /// At once, and the picture is forgotten: it may be of something nobody may see any more.
  func hide() {
    guard panel.isVisible else { return }
    panel.orderOut(nil)
    picture.clear()
    close.leave()
    (grip, laid) = (nil, nil)
  }

  // MARK: Layout

  private func lay(out picture: CGSize, cards: Int) {
    let width = max(picture.width, Self.least) + 2 * Self.inset
    let top = Double(cards - 1) * Self.peek
    let size = CGSize(width: width, height: top + Self.header + picture.height + Self.inset)
    if let laid, laid == (size, cards) { return }
    laid = (size, cards)
    let origin = grip == nil ? corner(for: size) : NSPoint(x: panel.frame.minX, y: panel.frame.maxY - size.height)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    panel.setFrame(NSRect(origin: origin, size: size), display: false)
    card.frame = NSRect(x: 0, y: top, width: width, height: size.height - top)
    for (i, view) in behind.enumerated() {
      let inset = Double(i + 1) * 14
      view.isHidden = i + 1 >= cards
      view.frame = NSRect(x: inset, y: top - Double(i + 1) * Self.peek, width: width - 2 * inset, height: 60)
      view.alphaValue = i == 0 ? 1 : 0.7
    }
    bar.frame = NSRect(x: 0, y: 0, width: width, height: Self.header)
    self.picture.frame = NSRect(
      x: (width - picture.width) / 2, y: Self.header, width: picture.width, height: picture.height)
    CATransaction.commit()
    place()
    panel.invalidateShadow()
  }

  /// The header from its start to its end, which is the right one for languages that begin there.
  private func place() {
    let width = bar.bounds.width
    for label in [title, count] { label.sizeToFit() }
    var end = width - 6 - 24
    let put = { [strings] (view: NSView, x: Double, y: Double, w: Double, h: Double) in
      view.frame = NSRect(x: strings.rtl ? width - x - w : x, y: y, width: w, height: h)
    }
    put(close, end, 6, 24, 24)
    if !count.stringValue.isEmpty {
      end -= 4 + count.frame.width
      put(count, end, (Self.header - count.frame.height) / 2, count.frame.width, count.frame.height)
    }
    put(icon, 11, 10, 16, 16)
    title.alignment = strings.rtl ? .right : .left
    let size = title.frame.size
    let wide = min(size.width, max(0, end - 8 - 6 - 7 - 34))
    put(title, 34, (Self.header - size.height) / 2, wide, size.height)
    put(dot, 34 + wide + 7, (Self.header - 6) / 2, 6, 6)
  }

  // MARK: Place

  /// Where the user has dragged it to, or else where they work.
  private func pick() -> NSScreen? {
    NSScreen.screens.first { home != nil && Self.id(of: $0) == home } ?? .main ?? NSScreen.screens.first
  }

  private static func id(of screen: NSScreen) -> CGDirectDisplayID? {
    screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID
  }

  private func corner(for size: CGSize) -> NSPoint {
    guard let free = screen?.visibleFrame.insetBy(dx: Self.margin, dy: Self.margin) else { return .zero }
    return NSPoint(
      x: isRight ? free.maxX - size.width : free.minX, y: isTop ? free.maxY - size.height : free.minY)
  }

  /// Into its corner again, after the displays have changed.
  private func land() {
    guard panel.isVisible, grip == nil else { return }
    screen = pick()
    panel.setFrameOrigin(corner(for: panel.frame.size))
  }

  private func grab() {
    let mouse = NSEvent.mouseLocation
    grip = CGSize(width: panel.frame.minX - mouse.x, height: panel.frame.maxY - mouse.y)
  }

  private func move() {
    guard let grip else { return }
    let mouse = NSEvent.mouseLocation
    panel.setFrameTopLeftPoint(NSPoint(x: mouse.x + grip.width, y: mouse.y + grip.height))
  }

  /// Into the nearest corner, which is remembered.
  private func snap() {
    guard grip != nil else { return }
    grip = nil
    let middle = NSPoint(x: panel.frame.midX, y: panel.frame.midY)
    screen = NSScreen.screens.first { $0.frame.contains(middle) } ?? screen
    guard let screen else { return }
    home = Self.id(of: screen)
    (isRight, isTop) = (middle.x > screen.frame.midX, middle.y > screen.frame.midY)
    UserDefaults.standard.set(isRight, forKey: "floatingRight")
    UserDefaults.standard.set(isTop, forKey: "floatingTop")
    NSAnimationContext.runAnimationGroup {
      $0.duration = Brand.reducedMotion ? 0 : 0.22
      $0.timingFunction = Brand.glide
      panel.animator().setFrameOrigin(corner(for: panel.frame.size))
    } completionHandler: { [weak self] in
      // The next picture may have had another size.
      self?.land()
    }
  }

  // MARK: Parts

  private class FlippedView: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  }

  /// White or nearly black, with a hairline around it, and a little darker or lighter behind another one.
  private final class CardView: FlippedView {
    private let isBehind: Bool

    init(isBehind: Bool) {
      self.isBehind = isBehind
      super.init(frame: .zero)
      wantsLayer = true
      layer?.cornerRadius = FloatingPanel.radius
      layer?.cornerCurve = .continuous
      layer?.masksToBounds = true
      layer?.borderWidth = 1
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override var wantsUpdateLayer: Bool { true }
    override func updateLayer() {
      let isDark = effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
      let shade = isDark ? (isBehind ? 0.186 : 0.112) : (isBehind ? 0.92 : 1)
      layer?.backgroundColor = CGColor(srgbRed: shade, green: shade, blue: shade, alpha: 1)
      layer?.borderColor = CGColor(gray: isDark ? 1 : 0, alpha: isBehind ? 0.16 : 0.12)
    }
  }

  private final class DragView: FlippedView {
    var onGrab: () -> Void = {}
    var onMove: () -> Void = {}
    var onDrop: () -> Void = {}
    private var hasMoved = false

    override func mouseDown(with event: NSEvent) { hasMoved = false }
    override func mouseDragged(with event: NSEvent) {
      if !hasMoved { onGrab() }
      hasMoved = true
      onMove()
    }
    override func mouseUp(with event: NSEvent) { if hasMoved { onDrop() } }
  }

  private final class PictureView: FlippedView {
    var onClick: () -> Void = {}
    private(set) var size = CGSize.zero
    private let image = CALayer()

    override init(frame: NSRect) {
      super.init(frame: frame)
      wantsLayer = true
      image.contentsGravity = .resize
      image.masksToBounds = true
      layer?.addSublayer(image)
      setAccessibilityElement(true)
      setAccessibilityRole(.button)
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    func show(_ picture: FloatPicture) {
      size = picture.size
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      image.contents = picture.image
      image.frame = CGRect(origin: .zero, size: size)
      // A tab has square ones, and gets those of the card around it.
      image.cornerRadius = picture.radius > 0 ? picture.radius : FloatingPanel.radius - FloatingPanel.inset
      CATransaction.commit()
    }
    func clear() { image.contents = nil }

    override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
    override func mouseUp(with event: NSEvent) {
      if bounds.contains(convert(event.locationInWindow, from: nil)) { onClick() }
    }
    override func accessibilityPerformPress() -> Bool {
      onClick()
      return true
    }
  }

  private final class CloseButton: NSButton {
    var onClick: () -> Void = {}

    init() {
      super.init(frame: .zero)
      isBordered = false
      image = NSImage(systemSymbolName: "xmark", accessibilityDescription: nil)?
        .withSymbolConfiguration(.init(pointSize: 11, weight: .medium))
      imagePosition = .imageOnly
      contentTintColor = .secondaryLabelColor
      wantsLayer = true
      layer?.cornerRadius = 7
      target = self
      action = #selector(clicked)
      addTrackingArea(
        NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used") }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseEntered(with event: NSEvent) {
      effectiveAppearance.performAsCurrentDrawingAppearance {
        layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.08).cgColor
      }
    }
    override func mouseExited(with event: NSEvent) { leave() }
    func leave() { layer?.backgroundColor = nil }
    @objc private func clicked() { onClick() }
  }
}
