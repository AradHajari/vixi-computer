import AppKit
import CoreGraphics
import Foundation
import QuartzCore

// MARK: - Vixi Brand Tokens (matches apps/browser-extension/src/page/overlay.ts)

private enum VixiColor {
  static let stageBg = NSColor(srgbRed: 11 / 255, green: 11 / 255, blue: 16 / 255, alpha: 1)
  static let stageFg = NSColor(srgbRed: 245 / 255, green: 245 / 255, blue: 247 / 255, alpha: 1)
  static let muted = NSColor(srgbRed: 161 / 255, green: 161 / 255, blue: 170 / 255, alpha: 1)
  static let logoStar = NSColor(srgbRed: 239 / 255, green: 64 / 255, blue: 54 / 255, alpha: 1)
  static let danger = NSColor(srgbRed: 255 / 255, green: 99 / 255, blue: 105 / 255, alpha: 1)
  static let dangerSoft = NSColor(srgbRed: 255 / 255, green: 99 / 255, blue: 105 / 255, alpha: 0.16)
  static let dangerHover = NSColor(srgbRed: 255 / 255, green: 99 / 255, blue: 105 / 255, alpha: 0.28)
  static let hairline = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.12)
  static let hover = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.08)
  static let pressed = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.14)
}

// MARK: - Protocol Models

private struct IncomingCommand: Decodable {
  let op: String
  let windowId: UInt32?
  let app: String?
  let note: String?
  let threadId: String?
  let x: Double?
  let y: Double?
  let toX: Double?
  let toY: Double?
  let action: String?
  let label: String?
}

private func emitJSON(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object, options: []),
    var line = String(data: data, encoding: .utf8)
  else { return }
  line.append("\n")
  if let bytes = line.data(using: .utf8) {
    FileHandle.standardOutput.write(bytes)
  }
}

// MARK: - Window Info & Coordinate Conversion

private struct WindowSnapshot {
  let cgBounds: CGRect
  let isOnscreen: Bool
}

private func primaryScreenHeight() -> CGFloat {
  if let primary = NSScreen.screens.first(where: { $0.frame.origin == .zero }) {
    return primary.frame.height
  }
  return NSScreen.main?.frame.height ?? 0
}

private func cgRectToAppKit(_ cgRect: CGRect) -> NSRect {
  let primaryH = primaryScreenHeight()
  let appKitY = primaryH - cgRect.origin.y - cgRect.size.height
  return NSRect(x: cgRect.origin.x, y: appKitY, width: cgRect.size.width, height: cgRect.size.height)
}

private func queryWindowSnapshot(_ windowId: UInt32) -> WindowSnapshot? {
  guard
    let raw = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowId))
      as? [[String: Any]],
    let info = raw.first
  else {
    return nil
  }
  guard let boundsDict = info[kCGWindowBounds as String] as? NSDictionary else {
    return nil
  }
  var rect = CGRect.zero
  guard CGRectMakeWithDictionaryRepresentation(boundsDict, &rect) else {
    return nil
  }
  if rect.width < 2 || rect.height < 2 {
    return nil
  }
  let onscreen = (info[kCGWindowIsOnscreen as String] as? Bool) ?? false
  return WindowSnapshot(cgBounds: rect, isOnscreen: onscreen)
}

private func rectsDiffer(_ a: NSRect, _ b: NSRect) -> Bool {
  abs(a.origin.x - b.origin.x) >= 0.5
    || abs(a.origin.y - b.origin.y) >= 0.5
    || abs(a.size.width - b.size.width) >= 0.5
    || abs(a.size.height - b.size.height) >= 0.5
}

// MARK: - Vixi Vector Paths

private func makeVixiArrowPath() -> CGPath {
  // Exact 24x24 ARROW silhouette from Chrome Use overlay.ts, offset so tip (3, 3) is at (0, 0).
  let p = CGMutablePath()
  p.move(to: CGPoint(x: 3.6, y: 3.1))
  p.addCurve(
    to: CGPoint(x: 1.9, y: 4.8),
    control1: CGPoint(x: 2.5, y: 2.7),
    control2: CGPoint(x: 1.5, y: 3.7)
  )
  p.addLine(to: CGPoint(x: 8.4, y: 23.8))
  p.addCurve(
    to: CGPoint(x: 10.7, y: 23.8),
    control1: CGPoint(x: 8.8, y: 24.9),
    control2: CGPoint(x: 10.3, y: 24.9)
  )
  p.addLine(to: CGPoint(x: 13.8, y: 15.6))
  p.addLine(to: CGPoint(x: 22.0, y: 12.5))
  p.addCurve(
    to: CGPoint(x: 22.0, y: 10.2),
    control1: CGPoint(x: 23.1, y: 12.1),
    control2: CGPoint(x: 23.1, y: 10.6)
  )
  p.closeSubpath()
  var translate = CGAffineTransform(translationX: -3, y: -3)
  return p.copy(using: &translate) ?? p
}

private final class VixiLogoView: NSView {
  override var isFlipped: Bool { true }

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override func draw(_ dirtyRect: NSRect) {
    guard let ctx = NSGraphicsContext.current?.cgContext else { return }
    let size = min(bounds.width, bounds.height)
    let scale = size / 416.0
    ctx.saveGState()
    ctx.scaleBy(x: scale, y: scale)

    // 4 white rounded squares (416x416 coordinate space)
    ctx.setFillColor(NSColor.white.cgColor)
    let squareRects = [
      CGRect(x: 0, y: 0, width: 124, height: 124),
      CGRect(x: 292, y: 0, width: 124, height: 124),
      CGRect(x: 0, y: 292, width: 124, height: 124),
      CGRect(x: 292, y: 292, width: 124, height: 124),
    ]
    for r in squareRects {
      let path = CGPath(roundedRect: r, cornerWidth: 30, cornerHeight: 30, transform: nil)
      ctx.addPath(path)
    }
    ctx.fillPath()

    // Red 8-point star (exact match to Chrome Use STAR path)
    let star = CGMutablePath()
    let center = CGPoint(x: 208, y: 208)
    star.move(to: CGPoint(x: 145, y: 21))
    star.addArc(tangent1End: center, tangent2End: CGPoint(x: 271, y: 21), radius: 11)
    star.addLine(to: CGPoint(x: 271, y: 21))
    star.addArc(tangent1End: CGPoint(x: 271, y: 145), tangent2End: CGPoint(x: 395, y: 145), radius: 51)
    star.addLine(to: CGPoint(x: 395, y: 145))
    star.addArc(tangent1End: center, tangent2End: CGPoint(x: 395, y: 271), radius: 11)
    star.addLine(to: CGPoint(x: 395, y: 271))
    star.addArc(tangent1End: CGPoint(x: 271, y: 271), tangent2End: CGPoint(x: 271, y: 395), radius: 51)
    star.addLine(to: CGPoint(x: 271, y: 395))
    star.addArc(tangent1End: center, tangent2End: CGPoint(x: 145, y: 395), radius: 11)
    star.addLine(to: CGPoint(x: 145, y: 395))
    star.addArc(tangent1End: CGPoint(x: 145, y: 271), tangent2End: CGPoint(x: 21, y: 271), radius: 51)
    star.addLine(to: CGPoint(x: 21, y: 271))
    star.addArc(tangent1End: center, tangent2End: CGPoint(x: 21, y: 145), radius: 11)
    star.addLine(to: CGPoint(x: 21, y: 145))
    star.addArc(tangent1End: CGPoint(x: 145, y: 145), tangent2End: CGPoint(x: 145, y: 21), radius: 51)
    star.closeSubpath()

    ctx.setFillColor(VixiColor.logoStar.cgColor)
    ctx.addPath(star)
    ctx.fillPath()
    ctx.restoreGState()
  }
}

// MARK: - Red Frame + Vixi Cursor View (click-through, top-left coordinates)

@MainActor
private final class FrameOverlayView: NSView {
  override var isFlipped: Bool { true }

  private let borderLayer = CAShapeLayer()
  private let glowLayer = CAShapeLayer()
  private let cursorContainer = CALayer()
  private let rippleLayer = CAShapeLayer()
  private let arrowLayer = CAShapeLayer()
  private let tagLayer = CALayer()
  private let tagTextLayer = CATextLayer()

  private var cursorVisible = false
  private var cursorPos = CGPoint.zero
  private var isResting = true
  private var restWorkItem: DispatchWorkItem?
  private var fadeWorkItem: DispatchWorkItem?
  private var dragWorkItem: DispatchWorkItem?

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    let root = CALayer()
    root.isGeometryFlipped = true
    root.masksToBounds = true
    layer = root

    // Soft inner red glow (static, zero idle GPU churn)
    glowLayer.fillRule = .evenOdd
    glowLayer.fillColor = VixiColor.logoStar.cgColor
    glowLayer.shadowColor = VixiColor.logoStar.cgColor
    glowLayer.shadowOpacity = 0.48
    glowLayer.shadowRadius = 18
    glowLayer.shadowOffset = .zero
    root.addSublayer(glowLayer)

    // Crisp 3pt red border
    borderLayer.fillColor = nil
    borderLayer.strokeColor = VixiColor.logoStar.cgColor
    borderLayer.lineWidth = 3
    root.addSublayer(borderLayer)

    // Cursor container positioned at tip (x, y)
    cursorContainer.opacity = 0
    cursorContainer.bounds = CGRect(x: 0, y: 0, width: 1, height: 1)

    // Click ripple ring centered on tip
    let rippleBounds = CGRect(x: -14, y: -14, width: 28, height: 28)
    rippleLayer.path = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: 28, height: 28), transform: nil)
    rippleLayer.frame = rippleBounds
    rippleLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
    rippleLayer.position = .zero
    rippleLayer.fillColor = nil
    rippleLayer.strokeColor = VixiColor.logoStar.cgColor
    rippleLayer.lineWidth = 2
    rippleLayer.opacity = 0
    cursorContainer.addSublayer(rippleLayer)

    // Vixi arrow pointer
    arrowLayer.path = makeVixiArrowPath()
    arrowLayer.fillColor = VixiColor.logoStar.cgColor
    arrowLayer.strokeColor = NSColor.white.cgColor
    arrowLayer.lineWidth = 1.6
    arrowLayer.lineJoin = .round
    arrowLayer.shadowColor = NSColor.black.cgColor
    arrowLayer.shadowOpacity = 0.42
    arrowLayer.shadowRadius = 4
    arrowLayer.shadowOffset = CGSize(width: 0, height: 2)
    cursorContainer.addSublayer(arrowLayer)

    // Dark #0B0B10 capsule label pill
    tagLayer.backgroundColor = VixiColor.stageBg.withAlphaComponent(0.92).cgColor
    tagLayer.borderColor = VixiColor.hairline.cgColor
    tagLayer.borderWidth = 1
    tagLayer.shadowColor = NSColor.black.cgColor
    tagLayer.shadowOpacity = 0.45
    tagLayer.shadowRadius = 8
    tagLayer.shadowOffset = CGSize(width: 0, height: 3)
    tagLayer.isHidden = true

    tagTextLayer.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
    tagTextLayer.fontSize = 12
    tagTextLayer.foregroundColor = VixiColor.stageFg.cgColor
    tagTextLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
    tagTextLayer.truncationMode = .end
    tagTextLayer.alignmentMode = .left
    tagLayer.addSublayer(tagTextLayer)
    cursorContainer.addSublayer(tagLayer)

    root.addSublayer(cursorContainer)
    updateFrameGeometry()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override func layout() {
    super.layout()
    updateFrameGeometry()
  }

  private func updateFrameGeometry() {
    guard let root = layer else { return }
    let b = bounds
    let radius: CGFloat = 10

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    root.cornerRadius = radius
    let insetRect = b.insetBy(dx: 1.5, dy: 1.5)
    if insetRect.width > 0 && insetRect.height > 0 {
      borderLayer.frame = b
      borderLayer.path = CGPath(
        roundedRect: insetRect,
        cornerWidth: max(0, radius - 1.5),
        cornerHeight: max(0, radius - 1.5),
        transform: nil
      )

      // Even-odd ring outside bounds so shadow casts strictly inward
      let outerRect = b.insetBy(dx: -40, dy: -40)
      let cutout = CGMutablePath()
      cutout.addRect(outerRect)
      cutout.addPath(CGPath(roundedRect: b, cornerWidth: radius, cornerHeight: radius, transform: nil))
      glowLayer.frame = b
      glowLayer.path = cutout
      glowLayer.shadowPath = cutout
    }

    if isResting && cursorVisible {
      let rest = restPoint()
      cursorPos = rest
      cursorContainer.position = rest
      layoutTag(at: rest, resting: true)
    }

    CATransaction.commit()
  }

  private func restPoint() -> CGPoint {
    let w = bounds.width
    let h = bounds.height
    let x = max(24, w - 42)
    let y = max(24, h - 84)
    return CGPoint(x: x, y: y)
  }

  func updateCursor(
    x: Double?,
    y: Double?,
    toX: Double?,
    toY: Double?,
    action: String?,
    label: String?
  ) {
    cancelTimers()

    let w = max(4, bounds.width)
    let h = max(4, bounds.height)
    let hasPoint = x != nil && y != nil

    updateTagText(label)

    if !cursorVisible {
      let start = restPoint()
      cursorPos = start
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      cursorContainer.position = start
      cursorContainer.opacity = 1
      CATransaction.commit()
      cursorVisible = true
    } else if cursorContainer.opacity < 1 {
      animateOpacity(to: 1, duration: 0.18)
    }

    if !hasPoint {
      isResting = true
      let rest = restPoint()
      glide(to: rest, duration: 0.18, resting: true)
      scheduleFade(after: 3.0)
      return
    }

    let clampedX = min(max(CGFloat(x!), 2), w - 2)
    let clampedY = min(max(CGFloat(y!), 2), h - 2)
    let target = CGPoint(x: clampedX, y: clampedY)
    isResting = false
    glide(to: target, duration: 0.18, resting: false)

    let normalizedAction = (action ?? "move").lowercased()
    let isClick =
      normalizedAction == "click"
      || normalizedAction == "double_click"
      || normalizedAction == "dblclick"
      || normalizedAction == "right_click"
      || normalizedAction == "rightclick"
    let isRightClick = normalizedAction == "right_click" || normalizedAction == "rightclick"

    if isClick {
      triggerRipple(dashed: isRightClick, delay: 0.16)
      if normalizedAction == "double_click" || normalizedAction == "dblclick" {
        triggerRipple(dashed: false, delay: 0.33)
      }
    }

    var restDelay = 0.60
    if normalizedAction == "drag", let tx = toX, let ty = toY {
      let dest = CGPoint(x: min(max(CGFloat(tx), 2), w - 2), y: min(max(CGFloat(ty), 2), h - 2))
      let work = DispatchWorkItem { [weak self] in
        self?.glide(to: dest, duration: 0.24, resting: false)
      }
      dragWorkItem = work
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.20, execute: work)
      restDelay = 0.90
    }

    let backWork = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.isResting = true
      let rest = self.restPoint()
      self.glide(to: rest, duration: 0.22, resting: true)
      self.scheduleFade(after: 3.0)
    }
    restWorkItem = backWork
    DispatchQueue.main.asyncAfter(deadline: .now() + restDelay, execute: backWork)
  }

  private func glide(to point: CGPoint, duration: CFTimeInterval, resting: Bool) {
    let from = cursorPos
    cursorPos = point

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layoutTag(at: point, resting: resting)
    cursorContainer.position = point
    CATransaction.commit()

    if hypot(point.x - from.x, point.y - from.y) >= 1 {
      let anim = CABasicAnimation(keyPath: "position")
      anim.fromValue = NSValue(point: from)
      anim.toValue = NSValue(point: point)
      anim.duration = duration
      anim.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1.0)
      cursorContainer.add(anim, forKey: "vixi.glide")
    }
  }

  private func updateTagText(_ label: String?) {
    let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if trimmed.isEmpty {
      tagLayer.isHidden = true
      return
    }
    tagLayer.isHidden = false
    let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    tagTextLayer.contentsScale = scale
    tagTextLayer.string = trimmed

    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12, weight: .semibold)
    ]
    let measured = (trimmed as NSString).size(withAttributes: attrs)
    let textW = min(ceil(measured.width), 240)
    let padX: CGFloat = 10
    let pillH: CGFloat = 24
    let pillW = textW + padX * 2

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    tagLayer.bounds = CGRect(x: 0, y: 0, width: pillW, height: pillH)
    tagLayer.cornerRadius = pillH / 2
    tagTextLayer.frame = CGRect(x: padX, y: (pillH - ceil(measured.height)) / 2, width: textW, height: ceil(measured.height))
    CATransaction.commit()
  }

  private func layoutTag(at point: CGPoint, resting: Bool) {
    guard !tagLayer.isHidden else { return }
    let pillW = tagLayer.bounds.width
    let pillH = tagLayer.bounds.height
    let w = bounds.width
    let h = bounds.height

    let tagX: CGFloat
    let tagY: CGFloat
    if resting {
      tagX = -pillW - 10
      tagY = -2
    } else {
      let preferLeft = point.x + 14 + pillW > w - 12
      let preferUp = point.y + 20 + pillH > h - 12
      tagX = preferLeft ? (-pillW - 10) : 14
      tagY = preferUp ? (-pillH - 10) : 20
    }
    tagLayer.anchorPoint = CGPoint(x: 0, y: 0)
    tagLayer.position = CGPoint(x: tagX, y: tagY)
  }

  private func triggerRipple(dashed: Bool, delay: CFTimeInterval) {
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      self.rippleLayer.lineDashPattern = dashed ? [4, 3] : nil
      CATransaction.commit()

      let scale = CABasicAnimation(keyPath: "transform.scale")
      scale.fromValue = 0.35
      scale.toValue = 1.75

      let opacity = CABasicAnimation(keyPath: "opacity")
      opacity.fromValue = 0.95
      opacity.toValue = 0.0

      let group = CAAnimationGroup()
      group.animations = [scale, opacity]
      group.duration = 0.48
      group.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1.0)
      group.isRemovedOnCompletion = true
      self.rippleLayer.add(group, forKey: "vixi.ripple")

      let press = CAKeyframeAnimation(keyPath: "transform.scale")
      press.values = [1.0, 0.82, 1.0]
      press.keyTimes = [0, 0.4, 1]
      press.duration = 0.22
      press.isRemovedOnCompletion = true
      self.arrowLayer.add(press, forKey: "vixi.press")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func scheduleFade(after seconds: TimeInterval) {
    fadeWorkItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      self.animateOpacity(to: 0, duration: 0.26)
      self.cursorVisible = false
    }
    fadeWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  private func animateOpacity(to value: Float, duration: CFTimeInterval) {
    let from = cursorContainer.opacity
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    cursorContainer.opacity = value
    CATransaction.commit()

    let anim = CABasicAnimation(keyPath: "opacity")
    anim.fromValue = from
    anim.toValue = value
    anim.duration = duration
    anim.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1.0)
    cursorContainer.add(anim, forKey: "vixi.opacity")
  }

  func cancelTimers() {
    restWorkItem?.cancel()
    restWorkItem = nil
    fadeWorkItem?.cancel()
    fadeWorkItem = nil
    dragWorkItem?.cancel()
    dragWorkItem = nil
  }
}

// MARK: - Clickable Bottom Capsule Pill Window (Non-Activating, Space-Bound)

private final class NonActivatingPanel: NSPanel {
  override var canBecomeKey: Bool { false }
  override var canBecomeMain: Bool { false }
}

@MainActor
private final class CapsuleButton: NSView {
  private let labelField = NSTextField(labelWithString: "")
  private let baseBg: NSColor
  private let hoverBg: NSColor
  private let onClick: () -> Void
  private var isHovered = false
  private var tracking: NSTrackingArea?

  init(title: String, textColor: NSColor, baseBg: NSColor, hoverBg: NSColor, onClick: @escaping () -> Void) {
    self.baseBg = baseBg
    self.hoverBg = hoverBg
    self.onClick = onClick
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 14
    layer?.backgroundColor = baseBg.cgColor

    labelField.stringValue = title
    labelField.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
    labelField.textColor = textColor
    labelField.alignment = .center
    labelField.lineBreakMode = .byClipping
    labelField.translatesAutoresizingMaskIntoConstraints = false
    addSubview(labelField)

    NSLayoutConstraint.activate([
      heightAnchor.constraint(equalToConstant: 28),
      labelField.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 12),
      labelField.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -12),
      labelField.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  override func updateTrackingAreas() {
    super.updateTrackingAreas()
    if let existing = tracking { removeTrackingArea(existing) }
    let area = NSTrackingArea(
      rect: bounds,
      options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
      owner: self,
      userInfo: nil
    )
    addTrackingArea(area)
    tracking = area
  }

  override func resetCursorRects() {
    super.resetCursorRects()
    addCursorRect(bounds, cursor: .pointingHand)
  }

  override func mouseEntered(with event: NSEvent) {
    isHovered = true
    layer?.backgroundColor = hoverBg.cgColor
  }

  override func mouseExited(with event: NSEvent) {
    if isHovered {
      isHovered = false
      layer?.backgroundColor = baseBg.cgColor
    }
  }

  override func mouseDown(with event: NSEvent) {
    layer?.opacity = 0.82
  }

  override func mouseUp(with event: NSEvent) {
    layer?.opacity = 1.0
    let local = convert(event.locationInWindow, from: nil)
    if bounds.contains(local) {
      onClick()
    }
  }
}

@MainActor
private final class PillContentView: NSView {
  private let backdrop = NSVisualEffectView()
  private let tintLayer = CALayer()
  private let logoView = VixiLogoView()
  private let titleField = NSTextField(labelWithString: "")
  private let noteField = NSTextField(labelWithString: "")
  private let textStack = NSStackView()

  init(
    appName: String,
    note: String?,
    onTakeControl: @escaping () -> Void,
    onStop: @escaping () -> Void
  ) {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 22
    layer?.masksToBounds = true
    layer?.borderWidth = 1
    layer?.borderColor = VixiColor.hairline.cgColor

    backdrop.material = .hudWindow
    backdrop.blendingMode = .behindWindow
    backdrop.state = .active
    backdrop.appearance = NSAppearance(named: .darkAqua)
    backdrop.wantsLayer = true
    backdrop.layer?.cornerRadius = 22
    backdrop.layer?.masksToBounds = true
    backdrop.translatesAutoresizingMaskIntoConstraints = false
    addSubview(backdrop)

    tintLayer.backgroundColor = VixiColor.stageBg.withAlphaComponent(0.84).cgColor
    backdrop.layer?.addSublayer(tintLayer)

    logoView.translatesAutoresizingMaskIntoConstraints = false

    titleField.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
    titleField.textColor = VixiColor.stageFg
    titleField.lineBreakMode = .byTruncatingTail
    titleField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    noteField.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
    noteField.textColor = VixiColor.muted
    noteField.lineBreakMode = .byTruncatingTail
    noteField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    textStack.orientation = .vertical
    textStack.alignment = .leading
    textStack.spacing = 0
    textStack.translatesAutoresizingMaskIntoConstraints = false
    textStack.addArrangedSubview(titleField)
    textStack.addArrangedSubview(noteField)

    let takeBtn = CapsuleButton(
      title: "Take control",
      textColor: VixiColor.stageFg,
      baseBg: VixiColor.hover,
      hoverBg: VixiColor.pressed,
      onClick: onTakeControl
    )
    takeBtn.translatesAutoresizingMaskIntoConstraints = false
    takeBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

    let stopBtn = CapsuleButton(
      title: "Stop",
      textColor: VixiColor.danger,
      baseBg: VixiColor.dangerSoft,
      hoverBg: VixiColor.dangerHover,
      onClick: onStop
    )
    stopBtn.translatesAutoresizingMaskIntoConstraints = false
    stopBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

    let buttonRow = NSStackView(views: [takeBtn, stopBtn])
    buttonRow.orientation = .horizontal
    buttonRow.spacing = 4
    buttonRow.translatesAutoresizingMaskIntoConstraints = false
    buttonRow.setContentHuggingPriority(.required, for: .horizontal)
    buttonRow.setContentCompressionResistancePriority(.required, for: .horizontal)

    let row = NSStackView(views: [logoView, textStack, buttonRow])
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = 12
    row.translatesAutoresizingMaskIntoConstraints = false
    addSubview(row)

    NSLayoutConstraint.activate([
      backdrop.leadingAnchor.constraint(equalTo: leadingAnchor),
      backdrop.trailingAnchor.constraint(equalTo: trailingAnchor),
      backdrop.topAnchor.constraint(equalTo: topAnchor),
      backdrop.bottomAnchor.constraint(equalTo: bottomAnchor),

      logoView.widthAnchor.constraint(equalToConstant: 20),
      logoView.heightAnchor.constraint(equalToConstant: 20),

      row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
      row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
      row.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])

    update(appName: appName, note: note)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  override func layout() {
    super.layout()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    tintLayer.frame = backdrop.bounds
    CATransaction.commit()
  }

  func update(appName: String, note: String?) {
    titleField.stringValue = "Vixi is using \(appName)"
    let cleanNote = note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    noteField.stringValue = cleanNote
    noteField.isHidden = cleanNote.isEmpty
  }

  func preferredSize(maxWidth: CGFloat) -> NSSize {
    layoutSubtreeIfNeeded()
    let fitting = fittingSize
    let width = min(max(fitting.width + 4, 280), max(280, maxWidth))
    return NSSize(width: ceil(width), height: 44)
  }
}

// MARK: - Attached Window Overlay Session

@MainActor
private final class ThreadRef {
  var id: String?
  init(_ id: String?) { self.id = id }
}

@MainActor
private final class WindowOverlaySession {
  let windowId: UInt32
  var appName: String
  var note: String?
  private let threadRef: ThreadRef

  var threadId: String? {
    get { threadRef.id }
    set { threadRef.id = newValue }
  }

  let frameWindow: NonActivatingPanel
  let frameView: FrameOverlayView
  let pillWindow: NonActivatingPanel
  let pillView: PillContentView

  var lastFrameRect: NSRect
  var isOrderedIn = false

  init(windowId: UInt32, appName: String, note: String?, threadId: String?, appKitRect: NSRect) {
    self.windowId = windowId
    self.appName = appName
    self.note = note
    let ref = ThreadRef(threadId)
    self.threadRef = ref
    self.lastFrameRect = appKitRect

    // 1. Click-through red frame + Vixi cursor window.
    // Uses .normal level and orders strictly relative to the target window so it NEVER floats
    // above the user's active window when the target is behind it, and NEVER steals focus.
    let fw = NonActivatingPanel(
      contentRect: appKitRect,
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    fw.isOpaque = false
    fw.backgroundColor = .clear
    fw.hasShadow = false
    fw.ignoresMouseEvents = true
    fw.level = .normal
    // Stay pinned to the target window's Space — NO .canJoinAllSpaces, NO .moveToActiveSpace.
    fw.collectionBehavior = [.managed, .ignoresCycle]
    fw.canHide = false
    fw.hidesOnDeactivate = false
    fw.isReleasedWhenClosed = false

    let fv = FrameOverlayView(frame: NSRect(origin: .zero, size: appKitRect.size))
    fw.contentView = fv
    self.frameWindow = fw
    self.frameView = fv

    // 2. Clickable dark glass bottom-center Vixi pill window.
    let pw = NonActivatingPanel(
      contentRect: NSRect(x: appKitRect.midX - 180, y: appKitRect.minY + 16, width: 360, height: 44),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    pw.isOpaque = false
    pw.backgroundColor = .clear
    pw.hasShadow = true
    pw.ignoresMouseEvents = false
    pw.level = .normal
    pw.collectionBehavior = [.managed, .ignoresCycle]
    pw.canHide = false
    pw.hidesOnDeactivate = false
    pw.isReleasedWhenClosed = false

    let capturedWindowId = windowId
    let pv = PillContentView(
      appName: appName,
      note: note,
      onTakeControl: {
        var payload: [String: Any] = [
          "event": "action",
          "action": "take_control",
          "windowId": capturedWindowId,
        ]
        if let tid = ref.id { payload["threadId"] = tid }
        emitJSON(payload)
      },
      onStop: {
        var payload: [String: Any] = [
          "event": "action",
          "action": "stop",
          "windowId": capturedWindowId,
        ]
        if let tid = ref.id { payload["threadId"] = tid }
        emitJSON(payload)
      }
    )
    pw.contentView = pv
    self.pillWindow = pw
    self.pillView = pv

    updatePillFrame(for: appKitRect)
  }

  func syncVisibility(isOnscreen: Bool) {
    if isOnscreen {
      // Order directly above the target CGWindowID so the overlay stays sandwiched on the target
      // window and never covers other windows the user has in front of it.
      frameWindow.order(.above, relativeTo: Int(windowId))
      pillWindow.order(.above, relativeTo: frameWindow.windowNumber)
      isOrderedIn = true
    } else if isOrderedIn {
      pillWindow.orderOut(nil)
      frameWindow.orderOut(nil)
      isOrderedIn = false
    }
  }

  func updateFramesIfChanged(_ newAppKitRect: NSRect) {
    guard rectsDiffer(lastFrameRect, newAppKitRect) else { return }
    lastFrameRect = newAppKitRect
    frameWindow.setFrame(newAppKitRect, display: true)
    updatePillFrame(for: newAppKitRect)
  }

  func updatePillText(appName: String? = nil, note: String?) {
    if let appName { self.appName = appName }
    self.note = note
    pillView.update(appName: self.appName, note: self.note)
    updatePillFrame(for: lastFrameRect)
  }

  private func updatePillFrame(for windowRect: NSRect) {
    // Never let the clickable pill overflow past a narrow window (e.g. basic Calculator).
    let available = max(140, windowRect.width - 16)
    let maxW = min(available, 540)
    let size = pillView.preferredSize(maxWidth: maxW)
    let clampedW = min(size.width, available)
    let x = round(windowRect.midX - clampedW / 2)
    let y = round(windowRect.minY + 16)
    let target = NSRect(x: x, y: y, width: clampedW, height: size.height)
    if rectsDiffer(pillWindow.frame, target) {
      pillWindow.setFrame(target, display: true)
    }
  }

  func close() {
    frameView.cancelTimers()
    pillWindow.orderOut(nil)
    frameWindow.orderOut(nil)
    pillWindow.close()
    frameWindow.close()
  }
}

// MARK: - Overlay Controller & 350ms Bounds-Sync Timer

@MainActor
private final class OverlayController {
  private var sessions: [UInt32: WindowOverlaySession] = [:]
  private var syncTimer: Timer?

  func handle(_ cmd: IncomingCommand) {
    switch cmd.op {
    case "attach":
      guard let windowId = cmd.windowId else { return }
      attach(
        windowId: windowId,
        appName: cmd.app ?? "App",
        note: cmd.note,
        threadId: cmd.threadId
      )
    case "note":
      guard let windowId = cmd.windowId, let session = sessions[windowId] else { return }
      session.updatePillText(note: cmd.note)
    case "cursor":
      guard let windowId = cmd.windowId, let session = sessions[windowId] else { return }
      session.frameView.updateCursor(
        x: cmd.x,
        y: cmd.y,
        toX: cmd.toX,
        toY: cmd.toY,
        action: cmd.action,
        label: cmd.label
      )
    case "detach":
      guard let windowId = cmd.windowId else { return }
      detach(windowId: windowId)
    case "detach_all":
      detachAll()
    default:
      break
    }
  }

  private func attach(windowId: UInt32, appName: String, note: String?, threadId: String?) {
    if let existing = sessions[windowId] {
      if let threadId { existing.threadId = threadId }
      existing.updatePillText(appName: appName, note: note)
      return
    }
    guard let snap = queryWindowSnapshot(windowId) else { return }
    let appKitRect = cgRectToAppKit(snap.cgBounds)
    let session = WindowOverlaySession(
      windowId: windowId,
      appName: appName,
      note: note,
      threadId: threadId,
      appKitRect: appKitRect
    )
    sessions[windowId] = session
    session.syncVisibility(isOnscreen: snap.isOnscreen)
    ensureSyncTimer()
  }

  private func detach(windowId: UInt32) {
    guard let session = sessions.removeValue(forKey: windowId) else { return }
    session.close()
    if sessions.isEmpty {
      stopSyncTimer()
    }
  }

  func detachAll() {
    for (_, session) in sessions {
      session.close()
    }
    sessions.removeAll()
    stopSyncTimer()
  }

  private func ensureSyncTimer() {
    guard syncTimer == nil else { return }
    let timer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.syncBounds()
      }
    }
    timer.tolerance = 0.05
    syncTimer = timer
  }

  private func stopSyncTimer() {
    syncTimer?.invalidate()
    syncTimer = nil
  }

  private func syncBounds() {
    guard !sessions.isEmpty else {
      stopSyncTimer()
      return
    }
    var closed: [UInt32] = []
    for (windowId, session) in sessions {
      guard let snap = queryWindowSnapshot(windowId) else {
        closed.append(windowId)
        continue
      }
      if !snap.isOnscreen {
        session.syncVisibility(isOnscreen: false)
        continue
      }
      let appKitRect = cgRectToAppKit(snap.cgBounds)
      session.updateFramesIfChanged(appKitRect)
      session.syncVisibility(isOnscreen: true)
    }
    for id in closed {
      detach(windowId: id)
      emitJSON(["event": "window_closed", "windowId": id])
    }
  }
}

// MARK: - App Entrypoint

@MainActor
private final class AppDelegate: NSObject, NSApplicationDelegate {
  let controller = OverlayController()

  func applicationDidFinishLaunching(_ notification: Notification) {
    startStdinReader(controller: controller)
  }

  func applicationWillTerminate(_ notification: Notification) {
    controller.detachAll()
  }
}

private func startStdinReader(controller: OverlayController) {
  let queue = DispatchQueue(label: "dev.tavix.vixi.overlay.stdin", qos: .userInteractive)
  queue.async {
    let decoder = JSONDecoder()
    while let line = readLine(strippingNewline: true) {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      guard let data = trimmed.data(using: .utf8),
        let cmd = try? decoder.decode(IncomingCommand.self, from: data)
      else { continue }
      DispatchQueue.main.async {
        controller.handle(cmd)
      }
    }
    // Clean exit on stdin EOF so no orphan overlay process can ever linger.
    DispatchQueue.main.async {
      controller.detachAll()
      NSApp.terminate(nil)
    }
  }
}

signal(SIGPIPE, SIG_IGN)
MainActor.assumeIsolated {
  let app = NSApplication.shared
  app.setActivationPolicy(.accessory)
  let delegate = AppDelegate()
  app.delegate = delegate
  withExtendedLifetime(delegate) {
    app.run()
  }
}
