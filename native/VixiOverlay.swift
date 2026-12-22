import AppKit
import CoreGraphics
import Foundation
import QuartzCore

// MARK: - Vixi Brand Tokens (exact parity with vixi-chrome/src/page/overlay.ts)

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

  // Cursor palette (matches vixi-chrome: #00b8aa -> #5b4ff5 -> #9d90ff)
  static let cursorTeal = NSColor(srgbRed: 0 / 255, green: 184 / 255, blue: 170 / 255, alpha: 1)
  static let cursorIndigo = NSColor(srgbRed: 91 / 255, green: 79 / 255, blue: 245 / 255, alpha: 1)
  static let cursorLavender = NSColor(srgbRed: 157 / 255, green: 144 / 255, blue: 255 / 255, alpha: 1)
  static let cursorRipple = NSColor(srgbRed: 124 / 255, green: 108 / 255, blue: 255 / 255, alpha: 1)
  static let cursorTagRing = NSColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.30)
}

// MARK: - Protocol Models

private struct IncomingCommand: Decodable {
  let op: String
  let windowId: UInt32?
  let app: String?
  let note: String?
  let threadId: String?
  let state: String?
  let x: Double?
  let y: Double?
  let toX: Double?
  let toY: Double?
  let action: String?
  let label: String?
  let dir: String?
  let live: Bool?
  let durationMs: Double?
  let open: Bool?
  let message: String?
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

private func isReducedMotion() -> Bool {
  NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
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

private func makeVixiArrowPath(offsetToTip: Bool = true) -> CGPath {
  // Exact 24x24 ARROW silhouette from vixi-chrome/src/page/overlay.ts, tip at (3, 3).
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
  if !offsetToTip { return p }
  var translate = CGAffineTransform(translationX: -3, y: -3)
  return p.copy(using: &translate) ?? p
}

private func makeChevronPath() -> CGPath {
  let p = CGMutablePath()
  p.move(to: CGPoint(x: 2.5, y: 4.5))
  p.addLine(to: CGPoint(x: 6.0, y: 8.0))
  p.addLine(to: CGPoint(x: 9.5, y: 4.5))
  return p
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

    // Red 8-point star (exact match to vixi-chrome STAR path)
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

// MARK: - Red Frame + Vixi Animated Gradient Cursor View (click-through, top-left coordinates)

@MainActor
private final class FrameOverlayView: NSView {
  override var isFlipped: Bool { true }

  private let frameGroup = CALayer()
  private let glowLayers: [CAShapeLayer] = (0..<4).map { _ in CAShapeLayer() }
  private let borderLayer = CAShapeLayer()

  private let cursorContainer = CALayer()
  private let haloLayer = CAShapeLayer()
  private let rippleOuterLayer = CAShapeLayer()
  private let rippleLayer = CAShapeLayer()
  private let arrowContainer = CALayer()
  private let arrowGradLayer = CAGradientLayer()
  private let arrowMaskLayer = CAShapeLayer()
  private let arrowStrokeLayer = CAShapeLayer()

  private let tagLayer = CALayer()
  private let chevronLayer = CAShapeLayer()
  private let tagTextLayer = CATextLayer()
  private let typingDotLayers: [CALayer] = (0..<3).map { _ in CALayer() }

  private var overlayState: String = "active"
  private var cursorVisible = false
  private var cursorPos = CGPoint.zero
  private var isResting = true
  private var lastStatusLabel: String = "Working…"
  private var lastStatusAction: String = "move"
  private var lastStatusDir: String?
  private var restWorkItem: DispatchWorkItem?
  private var fadeWorkItem: DispatchWorkItem?
  private var dragWorkItem: DispatchWorkItem?
  private var rippleWorkItems: [DispatchWorkItem] = []

  override init(frame frameRect: NSRect) {
    super.init(frame: frameRect)
    wantsLayer = true
    let root = CALayer()
    root.isGeometryFlipped = true
    root.masksToBounds = true
    layer = root

    // Layered soft inward red glow + crisp 3pt border (zero clipping artifacts, zero idle GPU churn)
    root.addSublayer(frameGroup)
    let glowAlphas: [CGFloat] = [0.05, 0.08, 0.13, 0.22]
    let glowWidths: [CGFloat] = [24, 16, 10, 5]
    for (idx, gl) in glowLayers.enumerated() {
      gl.fillColor = nil
      gl.strokeColor = VixiColor.logoStar.withAlphaComponent(glowAlphas[idx]).cgColor
      gl.lineWidth = glowWidths[idx]
      frameGroup.addSublayer(gl)
    }

    borderLayer.fillColor = nil
    borderLayer.strokeColor = VixiColor.logoStar.cgColor
    borderLayer.lineWidth = 3
    frameGroup.addSublayer(borderLayer)

    // Cursor container positioned at exact tip (x, y)
    cursorContainer.opacity = 0
    cursorContainer.bounds = CGRect(x: 0, y: 0, width: 1, height: 1)

    // Hover / drag halo centered on tip
    let circleBounds = CGRect(x: -14, y: -14, width: 28, height: 28)
    let circlePath = CGPath(ellipseIn: CGRect(x: 0, y: 0, width: 28, height: 28), transform: nil)
    haloLayer.path = circlePath
    haloLayer.frame = circleBounds
    haloLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
    haloLayer.position = .zero
    haloLayer.fillColor = nil
    haloLayer.strokeColor = VixiColor.cursorTeal.cgColor
    haloLayer.lineWidth = 2
    haloLayer.opacity = 0
    cursorContainer.addSublayer(haloLayer)

    // Crisp white outer ring behind click ripple (matches vixi-chrome box-shadow: 0 0 0 1px white/60%)
    rippleOuterLayer.path = circlePath
    rippleOuterLayer.frame = circleBounds
    rippleOuterLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
    rippleOuterLayer.position = .zero
    rippleOuterLayer.fillColor = nil
    rippleOuterLayer.strokeColor = NSColor.white.withAlphaComponent(0.65).cgColor
    rippleOuterLayer.lineWidth = 4
    rippleOuterLayer.opacity = 0
    cursorContainer.addSublayer(rippleOuterLayer)

    // Indigo click ripple ring centered on tip (#7c6cff)
    rippleLayer.path = circlePath
    rippleLayer.frame = circleBounds
    rippleLayer.anchorPoint = CGPoint(x: 0.5, y: 0.5)
    rippleLayer.position = .zero
    rippleLayer.fillColor = nil
    rippleLayer.strokeColor = VixiColor.cursorRipple.cgColor
    rippleLayer.lineWidth = 2
    rippleLayer.opacity = 0
    cursorContainer.addSublayer(rippleLayer)

    // Gradient Vixi arrow pointer (#00b8aa -> #5b4ff5 -> #9d90ff) with white stroke & drop shadow
    arrowContainer.bounds = CGRect(x: 0, y: 0, width: 26, height: 26)
    arrowContainer.anchorPoint = CGPoint(x: 3.0 / 26.0, y: 3.0 / 26.0)
    arrowContainer.position = .zero
    arrowContainer.shadowColor = NSColor.black.cgColor
    arrowContainer.shadowOpacity = 0.44
    arrowContainer.shadowRadius = 5
    arrowContainer.shadowOffset = CGSize(width: 0, height: 3)

    let unshiftedArrow = makeVixiArrowPath(offsetToTip: false)
    arrowMaskLayer.path = unshiftedArrow
    arrowMaskLayer.fillColor = NSColor.black.cgColor

    arrowGradLayer.frame = CGRect(x: 0, y: 0, width: 26, height: 26)
    arrowGradLayer.colors = [
      VixiColor.cursorTeal.cgColor,
      VixiColor.cursorIndigo.cgColor,
      VixiColor.cursorLavender.cgColor,
    ]
    arrowGradLayer.locations = [0.0, 0.45, 1.0]
    arrowGradLayer.startPoint = CGPoint(x: 3.0 / 26.0, y: 3.0 / 26.0)
    arrowGradLayer.endPoint = CGPoint(x: 19.0 / 26.0, y: 20.0 / 26.0)
    arrowGradLayer.mask = arrowMaskLayer
    arrowContainer.addSublayer(arrowGradLayer)

    arrowStrokeLayer.frame = CGRect(x: 0, y: 0, width: 26, height: 26)
    arrowStrokeLayer.path = unshiftedArrow
    arrowStrokeLayer.fillColor = nil
    arrowStrokeLayer.strokeColor = NSColor.white.cgColor
    arrowStrokeLayer.lineWidth = 1.8
    arrowStrokeLayer.lineJoin = .round
    arrowContainer.addSublayer(arrowStrokeLayer)

    cursorContainer.addSublayer(arrowContainer)

    // Vibrant #5b4ff5 indigo capsule label pill (matches vixi-chrome .cur-tag)
    tagLayer.backgroundColor = VixiColor.cursorIndigo.cgColor
    tagLayer.borderColor = VixiColor.cursorTagRing.cgColor
    tagLayer.borderWidth = 1
    tagLayer.shadowColor = NSColor.black.cgColor
    tagLayer.shadowOpacity = 0.48
    tagLayer.shadowRadius = 9
    tagLayer.shadowOffset = CGSize(width: 0, height: 4)
    tagLayer.isHidden = true

    // Scroll chevron inside tag pill
    chevronLayer.bounds = CGRect(x: 0, y: 0, width: 12, height: 12)
    chevronLayer.path = makeChevronPath()
    chevronLayer.fillColor = nil
    chevronLayer.strokeColor = NSColor.white.cgColor
    chevronLayer.lineWidth = 1.8
    chevronLayer.lineCap = .round
    chevronLayer.lineJoin = .round
    chevronLayer.isHidden = true
    tagLayer.addSublayer(chevronLayer)

    tagTextLayer.font = NSFont.systemFont(ofSize: 12, weight: .semibold)
    tagTextLayer.fontSize = 12
    tagTextLayer.foregroundColor = NSColor.white.cgColor
    tagTextLayer.contentsScale = NSScreen.main?.backingScaleFactor ?? 2
    tagTextLayer.truncationMode = .end
    tagTextLayer.alignmentMode = .left
    tagLayer.addSublayer(tagTextLayer)

    // 3 animated typing dots inside tag pill
    for dot in typingDotLayers {
      dot.bounds = CGRect(x: 0, y: 0, width: 3.5, height: 3.5)
      dot.cornerRadius = 1.75
      dot.backgroundColor = NSColor.white.cgColor
      dot.opacity = 0.35
      dot.isHidden = true
      tagLayer.addSublayer(dot)
    }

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

  func setState(_ newState: String) {
    overlayState = newState
    let targetFrameOpacity: Float
    let showGlow: Bool
    switch newState {
    case "idle":
      targetFrameOpacity = 0.45
      showGlow = false
      hideCursor()
    case "takeover", "stopped":
      targetFrameOpacity = 0.0
      showGlow = false
      hideCursor()
    default:
      targetFrameOpacity = 1.0
      showGlow = true
    }
    CATransaction.begin()
    CATransaction.setAnimationDuration(isReducedMotion() ? 0 : 0.28)
    frameGroup.opacity = targetFrameOpacity
    for gl in glowLayers {
      gl.opacity = showGlow ? 1.0 : 0.0
    }
    CATransaction.commit()
  }

  private func updateFrameGeometry() {
    guard let root = layer else { return }
    let b = bounds
    let radius: CGFloat = 10

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    root.cornerRadius = radius
    frameGroup.frame = b
    let insetRect = b.insetBy(dx: 1.5, dy: 1.5)
    if insetRect.width > 0 && insetRect.height > 0 {
      borderLayer.frame = b
      borderLayer.path = CGPath(
        roundedRect: insetRect,
        cornerWidth: max(0, radius - 1.5),
        cornerHeight: max(0, radius - 1.5),
        transform: nil
      )

      let glowInsets: [CGFloat] = [12, 8, 5, 2.5]
      for (idx, gl) in glowLayers.enumerated() {
        gl.frame = b
        let r = b.insetBy(dx: glowInsets[idx], dy: glowInsets[idx])
        if r.width > 0 && r.height > 0 {
          gl.path = CGPath(
            roundedRect: r,
            cornerWidth: max(0, radius - glowInsets[idx] * 0.5),
            cornerHeight: max(0, radius - glowInsets[idx] * 0.5),
            transform: nil
          )
        }
      }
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
    let barClear: CGFloat = w < 640 ? 60 : 0
    let x = max(24, w - 42)
    let y = max(24, h - 42 - barClear)
    return CGPoint(x: x, y: y)
  }

  private func currentRenderedPosition() -> CGPoint {
    if let pres = cursorContainer.presentation() {
      return pres.position
    }
    return cursorPos
  }

  private func glideDuration(from: CGPoint, to: CGPoint) -> CFTimeInterval {
    if isReducedMotion() { return 0 }
    let dist = hypot(to.x - from.x, to.y - from.y)
    if dist < 2 { return 0 }
    return min(0.42, max(0.24, 0.24 + Double(dist) * 0.00035))
  }

  func updateCursor(
    x: Double?,
    y: Double?,
    toX: Double?,
    toY: Double?,
    action: String?,
    label: String?,
    dir: String?,
    live: Bool,
    durationMs: Double?
  ) {
    if overlayState == "takeover" || overlayState == "stopped" { return }
    cancelTimers()

    let w = max(4, bounds.width)
    let h = max(4, bounds.height)
    let normalizedAction = normalizeAction(action)
    let hasPoint = x != nil && y != nil
    let isPointerAction =
      hasPoint
      && (normalizedAction == "click"
        || normalizedAction == "dblclick"
        || normalizedAction == "rightclick"
        || normalizedAction == "hover"
        || normalizedAction == "drag"
        || normalizedAction == "type"
        || normalizedAction == "move")

    let cleanLabel = (label ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveLabel = cleanLabel.isEmpty ? lastStatusLabel : cleanLabel

    let appearing = !cursorVisible
    if appearing {
      let start: CGPoint
      if live, let px = x, let py = y {
        start = CGPoint(x: min(max(CGFloat(px), 2), w - 2), y: min(max(CGFloat(py), 2), h - 2))
      } else {
        start = restPoint()
      }
      cursorPos = start
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      cursorContainer.position = start
      cursorContainer.opacity = 1
      CATransaction.commit()
      cursorVisible = true
    } else if cursorContainer.opacity < 1 {
      animateOpacity(to: 1, duration: isReducedMotion() ? 0 : 0.22)
    }

    if !isPointerAction {
      // Status-at-rest (reading, typing, scrolling, pressing key): rests in bottom-right corner.
      lastStatusLabel = effectiveLabel
      lastStatusAction = normalizedAction
      lastStatusDir = dir
      isResting = true
      applyActionVisuals(action: normalizedAction, dir: dir, resting: true)
      updateTagContent(label: effectiveLabel, action: normalizedAction, dir: dir)
      let rest = restPoint()
      let from = currentRenderedPosition()
      let dur = glideDuration(from: from, to: rest)
      glide(from: from, to: rest, duration: dur, resting: true, linear: false)
      scheduleFade(after: dur + 3.0)
      return
    }

    let clampedX = min(max(CGFloat(x!), 2), w - 2)
    let clampedY = min(max(CGFloat(y!), 2), h - 2)
    let target = CGPoint(x: clampedX, y: clampedY)
    isResting = false

    applyActionVisuals(action: normalizedAction, dir: dir, resting: false)
    updateTagContent(label: effectiveLabel, action: normalizedAction, dir: dir)

    if live {
      let from = currentRenderedPosition()
      if let tx = toX, let ty = toY {
        let dest = CGPoint(x: min(max(CGFloat(tx), 2), w - 2), y: min(max(CGFloat(ty), 2), h - 2))
        let segDur = isReducedMotion() ? 0 : max(0.03, min(1.5, (durationMs ?? 120) / 1000.0))
        // Snap smoothly from current position to segment start if nearby, then glide linearly over segDur.
        if hypot(target.x - from.x, target.y - from.y) > 4 && !appearing {
          glide(from: from, to: target, duration: 0.04, resting: false, linear: true)
          let work = DispatchWorkItem { [weak self] in
            self?.glide(from: target, to: dest, duration: segDur, resting: false, linear: true)
          }
          dragWorkItem = work
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.04, execute: work)
        } else {
          glide(from: target, to: dest, duration: segDur, resting: false, linear: true)
        }
      } else {
        let dur: CFTimeInterval = (isReducedMotion() || appearing) ? 0 : max(0.04, min(0.5, (durationMs ?? 40) / 1000.0))
        glide(from: from, to: target, duration: dur, resting: false, linear: true)
      }
      let backWork = DispatchWorkItem { [weak self] in
        self?.returnToRest()
      }
      restWorkItem = backWork
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.90, execute: backWork)
      return
    }

    let from = currentRenderedPosition()
    let leg1 = glideDuration(from: from, to: target)
    glide(from: from, to: target, duration: leg1, resting: false, linear: false)

    let isClick =
      normalizedAction == "click"
      || normalizedAction == "dblclick"
      || normalizedAction == "rightclick"
    let isRightClick = normalizedAction == "rightclick"

    if isClick {
      triggerRipple(dashed: isRightClick, delay: leg1)
      if normalizedAction == "dblclick" {
        triggerRipple(dashed: false, delay: leg1 + (isReducedMotion() ? 0 : 0.17))
      }
    }

    var totalTime = leg1
    if normalizedAction == "drag", let tx = toX, let ty = toY {
      let dest = CGPoint(x: min(max(CGFloat(tx), 2), w - 2), y: min(max(CGFloat(ty), 2), h - 2))
      let hold: CFTimeInterval = isReducedMotion() ? 0 : 0.12
      let leg2 = glideDuration(from: target, to: dest)
      let work = DispatchWorkItem { [weak self] in
        guard let self else { return }
        self.glide(from: target, to: dest, duration: leg2, resting: false, linear: false)
      }
      dragWorkItem = work
      DispatchQueue.main.asyncAfter(deadline: .now() + leg1 + hold, execute: work)
      totalTime += hold + leg2
    }

    let backDelay =
      totalTime
      + (isReducedMotion() ? 0.15 : 0.60)
      + (normalizedAction == "dblclick" && !isReducedMotion() ? 0.17 : 0)
    let backWork = DispatchWorkItem { [weak self] in
      self?.returnToRest()
    }
    restWorkItem = backWork
    DispatchQueue.main.asyncAfter(deadline: .now() + backDelay, execute: backWork)
  }

  private func returnToRest() {
    isResting = true
    applyActionVisuals(action: lastStatusAction, dir: lastStatusDir, resting: true)
    updateTagContent(label: lastStatusLabel, action: lastStatusAction, dir: lastStatusDir)
    let rest = restPoint()
    let from = currentRenderedPosition()
    let dur = glideDuration(from: from, to: rest)
    glide(from: from, to: rest, duration: dur, resting: true, linear: false)
    scheduleFade(after: dur + 3.0)
  }

  private func normalizeAction(_ raw: String?) -> String {
    switch (raw ?? "move").lowercased() {
    case "click": return "click"
    case "double_click", "dblclick": return "dblclick"
    case "right_click", "rightclick": return "rightclick"
    case "type_text", "set_value", "type": return "type"
    case "scroll": return "scroll"
    case "move_cursor", "hover": return "hover"
    case "drag", "draw": return "drag"
    default: return "move"
    }
  }

  private func applyActionVisuals(action: String, dir: String?, resting: Bool) {
    haloLayer.removeAnimation(forKey: "vixi.halo")
    CATransaction.begin()
    CATransaction.setDisableActions(true)

    if !resting && action == "hover" {
      haloLayer.fillColor = nil
      haloLayer.strokeColor = VixiColor.cursorTeal.cgColor
      haloLayer.opacity = 0.9
      arrowContainer.transform = CATransform3DIdentity
      if !isReducedMotion() {
        let pulse = CABasicAnimation(keyPath: "opacity")
        pulse.fromValue = 0.45
        pulse.toValue = 0.9
        pulse.duration = 0.6
        pulse.autoreverses = true
        pulse.repeatCount = .infinity
        haloLayer.add(pulse, forKey: "vixi.halo")
      }
    } else if !resting && action == "drag" {
      haloLayer.fillColor = VixiColor.cursorRipple.withAlphaComponent(0.28).cgColor
      haloLayer.strokeColor = VixiColor.cursorRipple.cgColor
      haloLayer.opacity = 0.9
      arrowContainer.transform = CATransform3DMakeScale(0.9, 0.9, 1)
    } else {
      haloLayer.opacity = 0
      arrowContainer.transform = CATransform3DIdentity
    }

    CATransaction.commit()
  }

  private func glide(
    from: CGPoint,
    to point: CGPoint,
    duration: CFTimeInterval,
    resting: Bool,
    linear: Bool
  ) {
    cursorPos = point
    cursorContainer.removeAnimation(forKey: "vixi.glide")

    CATransaction.begin()
    CATransaction.setDisableActions(true)
    layoutTag(at: point, resting: resting)
    cursorContainer.position = point
    CATransaction.commit()

    if duration > 0 && hypot(point.x - from.x, point.y - from.y) >= 1 {
      let anim = CABasicAnimation(keyPath: "position")
      anim.fromValue = NSValue(point: from)
      anim.toValue = NSValue(point: point)
      anim.duration = duration
      anim.timingFunction = linear
        ? CAMediaTimingFunction(name: .linear)
        : CAMediaTimingFunction(controlPoints: 0.22, 1.0, 0.36, 1.0)
      cursorContainer.add(anim, forKey: "vixi.glide")
    }
  }

  private func updateTagContent(label: String, action: String, dir: String?) {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty {
      tagLayer.isHidden = true
      stopTagAnimations()
      return
    }
    tagLayer.isHidden = false
    let scale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2
    tagTextLayer.contentsScale = scale
    tagTextLayer.string = trimmed

    let showChevron = action == "scroll"
    let showTyping = action == "type"

    let attrs: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12, weight: .semibold)
    ]
    let measured = (trimmed as NSString).size(withAttributes: attrs)
    let textW = min(ceil(measured.width), 240)
    let textH = ceil(measured.height)
    let padX: CGFloat = 10
    let pillH: CGFloat = 24
    let chevBlock: CGFloat = showChevron ? 17 : 0
    let dotsBlock: CGFloat = showTyping ? 20 : 0
    let pillW = padX + chevBlock + textW + dotsBlock + padX

    stopTagAnimations()

    CATransaction.begin()
    CATransaction.setDisableActions(true)

    tagLayer.bounds = CGRect(x: 0, y: 0, width: pillW, height: pillH)
    tagLayer.cornerRadius = pillH / 2

    if showChevron {
      chevronLayer.isHidden = false
      chevronLayer.position = CGPoint(x: padX + 6, y: pillH / 2)
      let isUp = (dir ?? "").lowercased() == "up"
      chevronLayer.transform = isUp
        ? CATransform3DMakeRotation(.pi, 0, 0, 1)
        : CATransform3DIdentity
    } else {
      chevronLayer.isHidden = true
    }

    tagTextLayer.frame = CGRect(
      x: padX + chevBlock,
      y: (pillH - textH) / 2,
      width: textW,
      height: textH
    )

    let dotsStartX = padX + chevBlock + textW + 6
    for (i, dot) in typingDotLayers.enumerated() {
      dot.isHidden = !showTyping
      if showTyping {
        dot.position = CGPoint(x: dotsStartX + CGFloat(i) * 5.5, y: pillH / 2)
        dot.opacity = isReducedMotion() ? 0.85 : 0.35
      }
    }

    CATransaction.commit()

    if !isReducedMotion() {
      if showChevron {
        let bob = CABasicAnimation(keyPath: "position.y")
        bob.fromValue = pillH / 2 - 1.5
        bob.toValue = pillH / 2 + 1.5
        bob.duration = 0.4
        bob.autoreverses = true
        bob.repeatCount = .infinity
        chevronLayer.add(bob, forKey: "vixi.bob")
      }
      if showTyping {
        let now = CACurrentMediaTime()
        for (i, dot) in typingDotLayers.enumerated() {
          let pulse = CABasicAnimation(keyPath: "opacity")
          pulse.fromValue = 0.35
          pulse.toValue = 1.0
          pulse.duration = 0.5
          pulse.beginTime = now + Double(i) * 0.15
          pulse.autoreverses = true
          pulse.repeatCount = .infinity
          dot.add(pulse, forKey: "vixi.dot")
        }
      }
    }
  }

  private func stopTagAnimations() {
    chevronLayer.removeAnimation(forKey: "vixi.bob")
    for dot in typingDotLayers {
      dot.removeAnimation(forKey: "vixi.dot")
    }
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
      let preferLeft = point.x + 14 + pillW + 8 > w && point.x - 10 - pillW >= 4
      let preferUp = point.y + 20 + pillH + 8 > h && point.y - 14 - pillH >= 4
      tagX = preferLeft ? (-pillW - 10) : 14
      tagY = preferUp ? (-pillH - 14) : 20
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
      self.rippleOuterLayer.lineDashPattern = dashed ? [4, 3] : nil
      CATransaction.commit()

      if isReducedMotion() { return }

      let scale = CABasicAnimation(keyPath: "transform.scale")
      scale.fromValue = 0.35
      scale.toValue = 1.72

      let opacity = CABasicAnimation(keyPath: "opacity")
      opacity.fromValue = 0.95
      opacity.toValue = 0.0

      let group = CAAnimationGroup()
      group.animations = [scale, opacity]
      group.duration = 0.62
      group.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1.0)
      group.isRemovedOnCompletion = true
      self.rippleLayer.add(group, forKey: "vixi.ripple")
      self.rippleOuterLayer.add(group, forKey: "vixi.rippleOuter")

      let press = CAKeyframeAnimation(keyPath: "transform.scale")
      press.values = [1.0, 0.82, 1.0]
      press.keyTimes = [0, 0.4, 1]
      press.duration = 0.25
      press.isRemovedOnCompletion = true
      self.arrowContainer.add(press, forKey: "vixi.press")
    }
    rippleWorkItems.append(work)
    if delay <= 0 {
      work.perform()
    } else {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }
  }

  private func scheduleFade(after seconds: TimeInterval) {
    fadeWorkItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.hideCursor()
    }
    fadeWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
  }

  func hideCursor() {
    cancelTimers()
    stopTagAnimations()
    haloLayer.removeAnimation(forKey: "vixi.halo")
    if cursorVisible {
      animateOpacity(to: 0, duration: isReducedMotion() ? 0 : 0.26)
      cursorVisible = false
    }
  }

  private func animateOpacity(to value: Float, duration: CFTimeInterval) {
    let from = cursorContainer.presentation()?.opacity ?? cursorContainer.opacity
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    cursorContainer.opacity = value
    CATransaction.commit()

    if duration > 0 {
      let anim = CABasicAnimation(keyPath: "opacity")
      anim.fromValue = from
      anim.toValue = value
      anim.duration = duration
      anim.timingFunction = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1.0)
      cursorContainer.add(anim, forKey: "vixi.opacity")
    }
  }

  func cancelTimers() {
    restWorkItem?.cancel()
    restWorkItem = nil
    fadeWorkItem?.cancel()
    fadeWorkItem = nil
    dragWorkItem?.cancel()
    dragWorkItem = nil
    for item in rippleWorkItems { item.cancel() }
    rippleWorkItems.removeAll()
  }
}

// MARK: - Clickable Bottom Capsule Pill Window (Non-Activating, Auto-Compact, Space-Bound)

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
    layer?.opacity = 0.85
    if !isReducedMotion() {
      layer?.setAffineTransform(CGAffineTransform(scaleX: 0.96, y: 0.96))
    }
  }

  override func mouseUp(with event: NSEvent) {
    layer?.opacity = 1.0
    layer?.setAffineTransform(.identity)
    let local = convert(event.locationInWindow, from: nil)
    if bounds.contains(local) {
      onClick()
    }
  }
}

@MainActor
private final class PillContentView: NSView {
  private let logoView = VixiLogoView()
  private let titleField = NSTextField(labelWithString: "")
  private let noteField = NSTextField(labelWithString: "")
  private let textStack = NSStackView()
  private let buttonRow = NSStackView()
  private let row = NSStackView()
  private var leadingConstraint: NSLayoutConstraint!
  private var trailingConstraint: NSLayoutConstraint!
  private var tracking: NSTrackingArea?

  var isCompact = false
  var isHovered = false
  var onLayoutChanged: (() -> Void)?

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
    layer?.backgroundColor = VixiColor.stageBg.cgColor
    layer?.borderWidth = 1
    layer?.borderColor = VixiColor.hairline.cgColor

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

    buttonRow.setViews([takeBtn, stopBtn], in: .leading)
    buttonRow.orientation = .horizontal
    buttonRow.spacing = 4
    buttonRow.translatesAutoresizingMaskIntoConstraints = false
    buttonRow.setContentHuggingPriority(.required, for: .horizontal)
    buttonRow.setContentCompressionResistancePriority(.required, for: .horizontal)

    row.setViews([logoView, textStack, buttonRow], in: .leading)
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = 12
    row.translatesAutoresizingMaskIntoConstraints = false
    addSubview(row)

    leadingConstraint = row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16)
    trailingConstraint = row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8)

    NSLayoutConstraint.activate([
      logoView.widthAnchor.constraint(equalToConstant: 20),
      logoView.heightAnchor.constraint(equalToConstant: 20),
      leadingConstraint,
      trailingConstraint,
      row.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])

    update(appName: appName, note: note)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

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

  override func mouseEntered(with event: NSEvent) {
    isHovered = true
    if isCompact {
      applyCompactAppearance()
      onLayoutChanged?()
    }
  }

  override func mouseExited(with event: NSEvent) {
    isHovered = false
    if isCompact {
      applyCompactAppearance()
      onLayoutChanged?()
    }
  }

  func setCompact(_ compact: Bool) {
    guard isCompact != compact else { return }
    isCompact = compact
    applyCompactAppearance()
    onLayoutChanged?()
  }

  private func applyCompactAppearance() {
    let collapsed = isCompact && !isHovered
    textStack.isHidden = collapsed
    buttonRow.isHidden = collapsed
    row.spacing = collapsed ? 0 : 12
    leadingConstraint.constant = collapsed ? 12 : 16
    trailingConstraint.constant = collapsed ? -12 : -8
  }

  func update(appName: String, note: String?) {
    titleField.stringValue = "Vixi is using \(appName)"
    let cleanNote = note?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    noteField.stringValue = cleanNote
    noteField.isHidden = cleanNote.isEmpty
  }

  func preferredSize(maxWidth: CGFloat) -> NSSize {
    let collapsed = isCompact && !isHovered
    if collapsed {
      return NSSize(width: 44, height: 44)
    }
    layoutSubtreeIfNeeded()
    let fitting = fittingSize
    let width = min(max(fitting.width + 6, 280), max(280, maxWidth))
    return NSSize(width: ceil(width), height: 44)
  }
}

// MARK: - Top Handoff Banner ("Your turn — <message>" + Continue button)

@MainActor
private final class HandoffBannerView: NSView {
  private let logoView = VixiLogoView()
  private let prefixField = NSTextField(labelWithString: "Your turn")
  private let messageField = NSTextField(labelWithString: "")

  init(onContinue: @escaping () -> Void) {
    super.init(frame: .zero)
    wantsLayer = true
    layer?.cornerRadius = 22
    layer?.masksToBounds = true
    layer?.backgroundColor = VixiColor.stageBg.cgColor
    layer?.borderWidth = 1
    layer?.borderColor = VixiColor.hairline.cgColor

    logoView.translatesAutoresizingMaskIntoConstraints = false

    prefixField.font = NSFont.systemFont(ofSize: 13, weight: .bold)
    prefixField.textColor = VixiColor.stageFg
    prefixField.setContentCompressionResistancePriority(.required, for: .horizontal)

    messageField.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
    messageField.textColor = VixiColor.muted
    messageField.lineBreakMode = .byTruncatingTail
    messageField.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

    let continueBtn = CapsuleButton(
      title: "Continue",
      textColor: NSColor.white,
      baseBg: VixiColor.logoStar,
      hoverBg: VixiColor.danger,
      onClick: onContinue
    )
    continueBtn.translatesAutoresizingMaskIntoConstraints = false
    continueBtn.setContentCompressionResistancePriority(.required, for: .horizontal)

    let row = NSStackView(views: [logoView, prefixField, messageField, continueBtn])
    row.orientation = .horizontal
    row.alignment = .centerY
    row.spacing = 10
    row.translatesAutoresizingMaskIntoConstraints = false
    addSubview(row)

    NSLayoutConstraint.activate([
      logoView.widthAnchor.constraint(equalToConstant: 20),
      logoView.heightAnchor.constraint(equalToConstant: 20),
      row.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
      row.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -8),
      row.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) not supported")
  }

  func setMessage(_ msg: String?) {
    let clean = (msg ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    messageField.stringValue = String(clean.prefix(180))
    messageField.isHidden = clean.isEmpty
  }

  func preferredSize(maxWidth: CGFloat) -> NSSize {
    layoutSubtreeIfNeeded()
    let fitting = fittingSize
    let width = min(max(fitting.width + 8, 220), max(220, maxWidth))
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
  let handoffWindow: NonActivatingPanel
  let handoffView: HandoffBannerView

  var lastFrameRect: NSRect
  var isOrderedIn = false
  var handoffOpen = false
  private var compactWorkItem: DispatchWorkItem?

  init(windowId: UInt32, appName: String, note: String?, threadId: String?, appKitRect: NSRect) {
    self.windowId = windowId
    self.appName = appName
    self.note = note
    let ref = ThreadRef(threadId)
    self.threadRef = ref
    self.lastFrameRect = appKitRect

    // 1. Click-through red frame + Vixi gradient cursor window.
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
    fw.collectionBehavior = [.managed, .ignoresCycle]
    fw.canHide = false
    fw.hidesOnDeactivate = false
    fw.isReleasedWhenClosed = false

    let fv = FrameOverlayView(frame: NSRect(origin: .zero, size: appKitRect.size))
    fw.contentView = fv
    self.frameWindow = fw
    self.frameView = fv

    // 2. Clickable dark bottom-center Vixi dock pill.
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

    // 3. Clickable top handoff banner (hidden unless computer_handoff is active).
    let hw = NonActivatingPanel(
      contentRect: NSRect(x: appKitRect.midX - 180, y: appKitRect.maxY - 60, width: 360, height: 44),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    hw.isOpaque = false
    hw.backgroundColor = .clear
    hw.hasShadow = true
    hw.ignoresMouseEvents = false
    hw.level = .normal
    hw.collectionBehavior = [.managed, .ignoresCycle]
    hw.canHide = false
    hw.hidesOnDeactivate = false
    hw.isReleasedWhenClosed = false

    let hv = HandoffBannerView(onContinue: {
      var payload: [String: Any] = [
        "event": "action",
        "action": "handoff_continue",
        "windowId": capturedWindowId,
      ]
      if let tid = ref.id { payload["threadId"] = tid }
      emitJSON(payload)
    })
    hw.contentView = hv
    self.handoffWindow = hw
    self.handoffView = hv

    pv.onLayoutChanged = { [weak self] in
      guard let self else { return }
      self.updatePillFrame(for: self.lastFrameRect)
    }

    updatePillFrame(for: appKitRect)
    updateHandoffFrame(for: appKitRect)
    scheduleAutoCompact()
  }

  func markActiveActivity() {
    frameView.setState("active")
    pillView.setCompact(false)
    scheduleAutoCompact()
  }

  func setState(_ state: String) {
    frameView.setState(state)
    compactWorkItem?.cancel()
    compactWorkItem = nil
    if state == "idle" {
      pillView.setCompact(true)
    } else {
      pillView.setCompact(false)
      if state == "active" {
        scheduleAutoCompact()
      }
    }
  }

  func setHandoff(open: Bool, message: String?) {
    handoffOpen = open
    handoffView.setMessage(message)
    updateHandoffFrame(for: lastFrameRect)
    if open && isOrderedIn {
      handoffWindow.order(.above, relativeTo: pillWindow.windowNumber)
    } else {
      handoffWindow.orderOut(nil)
    }
  }

  private func scheduleAutoCompact() {
    compactWorkItem?.cancel()
    let work = DispatchWorkItem { [weak self] in
      self?.pillView.setCompact(true)
    }
    compactWorkItem = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 9.0, execute: work)
  }

  func syncVisibility(isOnscreen: Bool) {
    if isOnscreen {
      // Order directly above target CGWindowID so overlay never floats above other windows.
      frameWindow.order(.above, relativeTo: Int(windowId))
      pillWindow.order(.above, relativeTo: frameWindow.windowNumber)
      if handoffOpen {
        handoffWindow.order(.above, relativeTo: pillWindow.windowNumber)
      }
      isOrderedIn = true
    } else if isOrderedIn {
      handoffWindow.orderOut(nil)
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
    updateHandoffFrame(for: newAppKitRect)
  }

  func updatePillText(appName: String? = nil, note: String?) {
    if let appName { self.appName = appName }
    self.note = note
    pillView.update(appName: self.appName, note: self.note)
    updatePillFrame(for: lastFrameRect)
  }

  private func updatePillFrame(for windowRect: NSRect) {
    let available = max(44, windowRect.width - 16)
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

  private func updateHandoffFrame(for windowRect: NSRect) {
    let available = max(180, windowRect.width - 24)
    let maxW = min(available, 540)
    let size = handoffView.preferredSize(maxWidth: maxW)
    let clampedW = min(size.width, available)
    let x = round(windowRect.midX - clampedW / 2)
    let y = round(windowRect.maxY - size.height - 16)
    let target = NSRect(x: x, y: y, width: clampedW, height: size.height)
    if rectsDiffer(handoffWindow.frame, target) {
      handoffWindow.setFrame(target, display: true)
    }
  }

  func close() {
    compactWorkItem?.cancel()
    compactWorkItem = nil
    frameView.cancelTimers()
    handoffWindow.orderOut(nil)
    pillWindow.orderOut(nil)
    frameWindow.orderOut(nil)
    handoffWindow.close()
    pillWindow.close()
    frameWindow.close()
  }
}

// MARK: - Overlay Controller & 120ms Bounds-Sync Timer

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
    case "state":
      guard let windowId = cmd.windowId, let session = sessions[windowId], let st = cmd.state else {
        return
      }
      session.setState(st)
    case "handoff":
      guard let windowId = cmd.windowId, let session = sessions[windowId] else { return }
      session.setHandoff(open: cmd.open ?? true, message: cmd.message)
    case "cursor":
      guard let windowId = cmd.windowId, let session = sessions[windowId] else { return }
      session.markActiveActivity()
      session.frameView.updateCursor(
        x: cmd.x,
        y: cmd.y,
        toX: cmd.toX,
        toY: cmd.toY,
        action: cmd.action,
        label: cmd.label,
        dir: cmd.dir,
        live: cmd.live ?? false,
        durationMs: cmd.durationMs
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
      existing.markActiveActivity()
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
    let timer = Timer.scheduledTimer(withTimeInterval: 0.12, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.syncBounds()
      }
    }
    timer.tolerance = 0.03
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
