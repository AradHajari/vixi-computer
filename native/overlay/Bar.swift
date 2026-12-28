// The dark capsule at the bottom of the window ("Vixi is using this window" + buttons) and the "Your turn" banner at the
// top. Both are panels of their own, because they take clicks and the rest of the overlay never does.
import AppKit

/// A panel that can never become key or main, so clicking it leaves the user's keyboard focus where it is.
final class QuietPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }

  init(clicks: Bool) {
    super.init(
      contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
      defer: false)
    isOpaque = false
    backgroundColor = .clear
    hasShadow = clicks
    ignoresMouseEvents = !clicks
    collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary, .ignoresCycle]
    canHide = false
    hidesOnDeactivate = false
    isReleasedWhenClosed = false
    animationBehavior = .none
  }
}

private final class CapsuleButton: NSButton {
  private let base: NSColor
  private let hover: NSColor
  private let onClick: () -> Void

  init(
    _ title: String, color: NSColor = Brand.text, base: NSColor = Brand.button,
    hover: NSColor = Brand.buttonHover, onClick: @escaping () -> Void
  ) {
    self.base = base
    self.hover = hover
    self.onClick = onClick
    super.init(frame: .zero)
    isBordered = false
    wantsLayer = true
    layer?.cornerRadius = 14
    layer?.backgroundColor = base.cgColor
    attributedTitle = NSAttributedString(
      string: title,
      attributes: [.font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: color])
    target = self
    action = #selector(clicked)
    setContentCompressionResistancePriority(.required, for: .horizontal)
    setContentHuggingPriority(.required, for: .horizontal)
    heightAnchor.constraint(equalToConstant: 28).isActive = true
    widthAnchor.constraint(equalToConstant: ceil(attributedTitle.size().width) + 24).isActive = true
    addTrackingArea(
      NSTrackingArea(
        rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("not used") }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override func resetCursorRects() { addCursorRect(bounds, cursor: .pointingHand) }
  override func mouseEntered(with event: NSEvent) { layer?.backgroundColor = hover.cgColor }
  override func mouseExited(with event: NSEvent) { layer?.backgroundColor = base.cgColor }
  @objc private func clicked() { onClick() }
}

private func capsule(_ views: [NSView], rtl: Bool) -> NSStackView {
  let row = NSStackView(views: views)
  row.orientation = .horizontal
  row.alignment = .centerY
  row.spacing = 12
  row.userInterfaceLayoutDirection = rtl ? .rightToLeft : .leftToRight
  row.edgeInsets = NSEdgeInsets(
    top: 8, left: rtl ? 8 : 16, bottom: 8, right: rtl ? 16 : 8)
  row.wantsLayer = true
  row.layer?.backgroundColor = Brand.stage.cgColor
  row.layer?.borderColor = Brand.hairline.cgColor
  row.layer?.borderWidth = 1
  row.layer?.cornerRadius = 22
  return row
}

private func logo() -> NSView {
  let view = LogoView()
  view.widthAnchor.constraint(equalToConstant: 20).isActive = true
  view.heightAnchor.constraint(equalToConstant: 20).isActive = true
  return view
}

private func words(_ text: String, weight: NSFont.Weight) -> NSTextField {
  let field = NSTextField(labelWithString: text)
  field.font = .systemFont(ofSize: 13, weight: weight)
  field.textColor = Brand.text
  field.lineBreakMode = .byTruncatingTail
  field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
  return field
}

final class Bar: NSObject {
  private static let compactAfter = 9.0
  /// Of a title that has less room than this, there is nothing to read.
  private static let leastTitle: CGFloat = 60
  let panel = QuietPanel(clicks: true)
  var onButton: (String) -> Void = { _ in }

  private var state = OverlayState.active
  private var strings = Strings()
  private var window = NSRect.zero
  private var compact = false
  private var hovered = false
  private var compactTimer: DispatchWorkItem?
  private var title: NSTextField?

  /// Shows a state, at full size. An active bar shrinks to the logo after a few seconds, an idle one at once.
  func show(_ state: OverlayState, strings: Strings) {
    self.state = state
    self.strings = strings
    compactTimer?.cancel()
    compact = state == .idle
    if state == .active {
      let timer = DispatchWorkItem { [weak self] in
        self?.compact = true
        self?.render()
      }
      compactTimer = timer
      DispatchQueue.main.asyncAfter(deadline: .now() + Self.compactAfter, execute: timer)
    }
    render()
  }

  func place(in window: NSRect) {
    self.window = window
    layout()
  }

  func close() {
    compactTimer?.cancel()
    panel.close()
  }

  private func render() {
    var views = [logo()]
    title = nil
    if !compact || hovered {
      let text: String
      let buttons: [NSView]
      switch state {
      case .active, .idle:
        text = strings.using
        buttons = [
          button(strings.takeover, "takeover"),
          CapsuleButton(
            strings.stop, color: Brand.danger, base: Brand.dangerSoft, hover: Brand.dangerHover
          ) { [weak self] in self?.onButton("stop") },
        ]
      case .takeover:
        text = strings.control
        buttons = [button(strings.handback, "handback")]
      case .stopped:
        text = strings.stopped
        buttons = [button(strings.resume, "handback"), button(strings.dismiss, "dismiss")]
      }
      let group = NSStackView(views: buttons)
      group.spacing = 4
      group.userInterfaceLayoutDirection = strings.rtl ? .rightToLeft : .leftToRight
      let label = words(text, weight: .semibold)
      title = label
      views += [label, group]
    }
    let row = capsule(views, rtl: strings.rtl)
    if views.count == 1 { row.edgeInsets = NSEdgeInsets(top: 12, left: 12, bottom: 12, right: 12) }
    row.addTrackingArea(
      NSTrackingArea(
        rect: .zero, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    panel.contentView = row
    layout()
  }

  private func layout() {
    guard window.width > 0, let content = panel.contentView else { return }
    let most = min(window.width * 0.92, 560)
    title?.isHidden = false
    if let title, title.fittingSize.width - (content.fittingSize.width - most) < Self.leastTitle { title.isHidden = true }
    let width = min(ceil(content.fittingSize.width), most)
    panel.setFrame(
      NSRect(x: (window.midX - width / 2).rounded(), y: window.minY + 16, width: width, height: 44),
      display: true)
    panel.invalidateShadow()
  }

  private func button(_ title: String, _ action: String) -> NSView {
    CapsuleButton(title) { [weak self] in self?.onButton(action) }
  }

  // AppKit knows them by these names. An object that is no NSResponder has to give them itself.
  @objc(mouseEntered:) func mouseEntered(with event: NSEvent) { hover(true) }
  @objc(mouseExited:) func mouseExited(with event: NSEvent) { hover(false) }

  private func hover(_ inside: Bool) {
    guard hovered != inside else { return }
    hovered = inside
    // Replacing the view under the pointer inside its own tracking callback would drop the exit event.
    if compact { DispatchQueue.main.async { [weak self] in self?.render() } }
  }
}

final class Banner {
  let panel = QuietPanel(clicks: true)
  var onContinue: () -> Void = {}
  private(set) var open = false
  private var window = NSRect.zero

  /// `app` comes from the system: the agent's message is its own text and could claim to be anyone.
  func show(_ message: String, app: String, strings: Strings) {
    open = true
    let site = words(app, weight: .bold)
    site.setContentCompressionResistancePriority(.required, for: .horizontal)
    let text = words(message, weight: .semibold)
    text.lineBreakMode = .byWordWrapping
    text.maximumNumberOfLines = 4
    text.preferredMaxLayoutWidth = 320
    let done = CapsuleButton(
      strings.continue, color: .white, base: Brand.star, hover: Brand.danger
    ) { [weak self] in self?.onContinue() }
    panel.contentView = capsule([logo(), site, text, done], rtl: strings.rtl)
    layout()
  }

  func hide() {
    open = false
    panel.orderOut(nil)
  }

  func place(in window: NSRect) {
    self.window = window
    layout()
  }

  private func layout() {
    guard open, window.width > 0, window.height > 0, let content = panel.contentView else { return }
    let fit = content.fittingSize
    let width = min(ceil(fit.width), window.width * 0.92, 560)
    let height = min(max(44, ceil(fit.height)), max(44, window.height - 32))
    panel.setFrame(
      NSRect(
        x: (window.midX - width / 2).rounded(), y: window.maxY - 16 - height, width: width,
        height: height), display: true)
    panel.invalidateShadow()
  }
}
