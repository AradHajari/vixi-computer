// How the floating window looks and feels: the card of the chat, small, in a corner of the screen. It never takes the
// keyboard from the user's window. The header moves it, and a click on the picture brings the real one to the front.
import AppKit

final class FloatingPanel: NSObject {
  private static let width = 360.0
  private static let least = 220.0
  private static let tallest = 300.0
  private static let header = 36.0
  /// How far the cards behind it look out at the top.
  private static let peek = 6.0
  private static let margin = 20.0
  private static let radius = 16.0
  private static let fade = 0.16

  /// "open", "close" or "off".
  var onAction: (String) -> Void = { _ in }
  var strings = Strings() { didSet { write() } }

  private let panel = QuietPanel(clicks: true)
  private let root = FlippedView()
  private let card = CardView()
  private let behind = [CardView(), CardView()]
  private let bar = DragView()
  private let icon = NSImageView()
  private let title = NSTextField(labelWithString: "")
  private let count = NSTextField(labelWithString: "")
  private let close = CloseButton()
  private let picture = PictureView()
  private var isRight = UserDefaults.standard.object(forKey: "floatingRight") as? Bool ?? true
  private var isTop = UserDefaults.standard.bool(forKey: "floatingTop")
  private var screen: NSScreen?
  private var shownApp: pid_t?

  /// The size of a picture of `size` in the window, in points.
  static func pictureSize(for size: CGSize) -> CGSize {
    let scale = min(width / size.width, tallest / size.height)
    return CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
  }

  override init() {
    super.init()
    panel.title = "Vixi Preview"
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    panel.contentView = root
    for view in behind.reversed() { root.addSubview(view) }
    root.addSubview(card)
    for view in [bar, picture] { card.addSubview(view) }
    for view in [icon, title, count, close] { bar.addSubview(view) }
    title.font = .systemFont(ofSize: 12.5, weight: .medium)
    title.lineBreakMode = .byTruncatingTail
    count.font = .monospacedDigitSystemFont(ofSize: 11.5, weight: .regular)
    count.textColor = .secondaryLabelColor
    icon.contentTintColor = .secondaryLabelColor
    icon.imageScaling = .scaleProportionallyUpOrDown
    close.onClick = { [weak self] in self?.onAction("close") }
    picture.onClick = { [weak self] in self?.onAction("open") }
    bar.onMove = { [weak self] in self?.move(by: $0) }
    bar.onDrop = { [weak self] in self?.snap() }
    card.menu = NSMenu()
    write()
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
    picture.setAccessibilityLabel(strings.show)
  }

  @objc private func chosen(_ item: NSMenuItem) { onAction(item.representedObject as! String) }

  /// `near`: where the real window is. The one with the picture belongs on the same screen.
  func show(_ picture: FloatPicture, _ message: FloatMessage, on near: NSRect?) {
    let isNew = !panel.isVisible
    if isNew {
      let middle = near.map { NSPoint(x: $0.midX, y: $0.midY) }
      screen = NSScreen.screens.first { middle.map($0.frame.contains) == true } ?? .main
    }
    if message.pid != shownApp || icon.image == nil {
      shownApp = message.pid
      icon.image =
        message.pid.flatMap { NSRunningApplication(processIdentifier: $0)?.icon }
        ?? NSImage(systemSymbolName: "globe", accessibilityDescription: nil)
    }
    title.stringValue = message.title
    count.stringValue = message.count > 1 ? "\(message.place)/\(message.count)" : ""
    self.picture.show(picture)
    lay(out: Self.pictureSize(for: picture.size), cards: min(message.count, 3))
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
  }

  // MARK: Layout

  private func lay(out picture: CGSize, cards: Int) {
    let width = max(picture.width, Self.least)
    let top = Double(cards - 1) * Self.peek
    let size = CGSize(width: width, height: top + Self.header + picture.height)
    if root.frame.size != size {
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      panel.setFrame(NSRect(origin: corner(for: size), size: size), display: false)
      card.frame = NSRect(x: 0, y: top, width: width, height: size.height - top)
      for (i, view) in behind.enumerated() {
        let inset = Double(i + 1) * 14
        view.isHidden = i + 1 >= cards
        view.frame = NSRect(x: inset, y: top - Double(i + 1) * Self.peek, width: width - 2 * inset, height: 60)
        view.alphaValue = i == 0 ? 0.9 : 0.7
      }
      bar.frame = NSRect(x: 0, y: 0, width: width, height: Self.header)
      self.picture.frame = NSRect(x: 0, y: Self.header, width: width, height: picture.height)
      CATransaction.commit()
    }
    place()
    panel.invalidateShadow()
  }

  /// The header from its start to its end, which is the right one for languages that begin there.
  private func place() {
    let width = bar.bounds.width
    count.sizeToFit()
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
    let height = ceil(title.intrinsicContentSize.height)
    put(title, 34, (Self.header - height) / 2, end - 8 - 34, height)
  }

  private func corner(for size: CGSize) -> NSPoint {
    let free = (screen ?? NSScreen.main ?? NSScreen.screens[0]).visibleFrame.insetBy(dx: Self.margin, dy: Self.margin)
    return NSPoint(
      x: isRight ? free.maxX - size.width : free.minX, y: isTop ? free.maxY - size.height : free.minY)
  }

  private func move(by delta: CGSize) {
    panel.setFrameOrigin(NSPoint(x: panel.frame.minX + delta.width, y: panel.frame.minY - delta.height))
  }

  /// Into the nearest corner, which is remembered.
  private func snap() {
    let middle = NSPoint(x: panel.frame.midX, y: panel.frame.midY)
    screen = NSScreen.screens.first { $0.frame.contains(middle) } ?? screen
    guard let frame = screen?.frame else { return }
    (isRight, isTop) = (middle.x > frame.midX, middle.y > frame.midY)
    UserDefaults.standard.set(isRight, forKey: "floatingRight")
    UserDefaults.standard.set(isTop, forKey: "floatingTop")
    NSAnimationContext.runAnimationGroup {
      $0.duration = Brand.reducedMotion ? 0 : 0.22
      $0.timingFunction = Brand.glide
      panel.animator().setFrameOrigin(corner(for: panel.frame.size))
    }
  }

  // MARK: Parts

  private class FlippedView: NSView {
    override var isFlipped: Bool { true }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  }

  /// White or nearly black, with a hairline around it.
  private final class CardView: FlippedView {
    override init(frame: NSRect) {
      super.init(frame: frame)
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
      layer?.backgroundColor = isDark ? CGColor(srgbRed: 0.11, green: 0.11, blue: 0.118, alpha: 1) : .white
      layer?.borderColor = CGColor(gray: isDark ? 1 : 0, alpha: 0.12)
    }
  }

  private final class DragView: FlippedView {
    var onMove: (CGSize) -> Void = { _ in }
    var onDrop: () -> Void = {}
    private var hasMoved = false

    override func mouseDown(with event: NSEvent) { hasMoved = false }
    override func mouseDragged(with event: NSEvent) {
      hasMoved = true
      onMove(CGSize(width: event.deltaX, height: event.deltaY))
    }
    override func mouseUp(with event: NSEvent) { if hasMoved { onDrop() } }
  }

  private final class PictureView: FlippedView {
    var onClick: () -> Void = {}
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
      let size = FloatingPanel.pictureSize(for: picture.size)
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      image.contents = picture.image
      image.frame = CGRect(x: (max(size.width, FloatingPanel.least) - size.width) / 2, y: 0, width: size.width, height: size.height)
      image.cornerRadius = picture.corner * size.width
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
    override func mouseExited(with event: NSEvent) { layer?.backgroundColor = nil }
    @objc private func clicked() { onClick() }
  }
}
