// Vixi's colours, logo and pointer, the same values as Vixi for Chrome's page overlay.
import AppKit

enum Brand {
  /// Neither this nor the label's colour is quite opaque. macOS does not draw the window under what is, and a picture from just
  /// when the bar or the label changes would have a hole where it was.
  static let stage = rgb(11, 11, 16, 0.99)
  static let text = rgb(245, 245, 247)
  static let star = rgb(239, 64, 54)
  static let danger = rgb(255, 99, 105)
  static let dangerSoft = rgb(255, 99, 105, 0.16)
  static let dangerHover = rgb(255, 99, 105, 0.28)
  static let hairline = rgb(255, 255, 255, 0.1)
  static let button = rgb(255, 255, 255, 0.07)
  static let buttonHover = rgb(255, 255, 255, 0.12)
  static let teal = rgb(0, 184, 170)
  static let indigo = rgb(91, 79, 245, 0.99)
  static let lavender = rgb(157, 144, 255)
  static let ripple = rgb(124, 108, 255)

  static let easeOut = CAMediaTimingFunction(controlPoints: 0.2, 0.8, 0.2, 1)
  static let glide = CAMediaTimingFunction(controlPoints: 0.22, 1, 0.36, 1)
  static let linear = CAMediaTimingFunction(name: .linear)

  static var reducedMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

  private static func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: r / 255, green: g / 255, blue: b / 255, alpha: a)
  }

  /// The pointer silhouette in a 24 x 24 box, tip at (3, 3).
  static let arrow: CGPath = {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: 3.6, y: 3.1))
    p.addCurve(
      to: CGPoint(x: 1.9, y: 4.8), control1: CGPoint(x: 2.5, y: 2.7),
      control2: CGPoint(x: 1.5, y: 3.7))
    p.addLine(to: CGPoint(x: 8.4, y: 23.8))
    p.addCurve(
      to: CGPoint(x: 10.7, y: 23.8), control1: CGPoint(x: 8.8, y: 24.9),
      control2: CGPoint(x: 10.3, y: 24.9))
    p.addLine(to: CGPoint(x: 13.8, y: 15.6))
    p.addLine(to: CGPoint(x: 22, y: 12.5))
    p.addCurve(
      to: CGPoint(x: 22, y: 10.2), control1: CGPoint(x: 23.1, y: 12.1),
      control2: CGPoint(x: 23.1, y: 10.6))
    p.closeSubpath()
    return p
  }()

  static let chevron: CGPath = {
    let p = CGMutablePath()
    p.move(to: CGPoint(x: 2.5, y: 4.5))
    p.addLine(to: CGPoint(x: 6, y: 8))
    p.addLine(to: CGPoint(x: 9.5, y: 4.5))
    return p
  }()

  /// Four rounded squares of the logo, in a 416 x 416 box.
  static let logoSquares: CGPath = {
    let p = CGMutablePath()
    for origin in [(0, 0), (292, 0), (0, 292), (292, 292)] {
      p.addRoundedRect(
        in: CGRect(x: origin.0, y: origin.1, width: 124, height: 124), cornerWidth: 30,
        cornerHeight: 30)
    }
    return p
  }()

  /// The eight-point star of the logo, in the same box: the top spike and its shoulder, turned four times.
  static let logoStar: CGPath = {
    let p = CGMutablePath()
    let center = CGPoint(x: 208, y: 208)
    p.move(to: CGPoint(x: 145, y: 21))
    for turn in 0..<4 {
      let t = CGAffineTransform(translationX: 208, y: 208).rotated(by: CGFloat(turn) * .pi / 2)
        .translatedBy(x: -208, y: -208)
      p.addArc(
        tangent1End: center, tangent2End: CGPoint(x: 271, y: 21).applying(t), radius: 11)
      p.addLine(to: CGPoint(x: 271, y: 21).applying(t))
      p.addArc(
        tangent1End: CGPoint(x: 271, y: 145).applying(t),
        tangent2End: CGPoint(x: 395, y: 145).applying(t), radius: 51)
      p.addLine(to: CGPoint(x: 395, y: 145).applying(t))
    }
    p.closeSubpath()
    return p
  }()
}

final class LogoView: NSView {
  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    guard let ctx = NSGraphicsContext.current?.cgContext else { return }
    let scale = min(bounds.width, bounds.height) / 416
    ctx.scaleBy(x: scale, y: scale)
    ctx.addPath(Brand.logoSquares)
    ctx.setFillColor(NSColor.white.cgColor)
    ctx.fillPath()
    ctx.addPath(Brand.logoStar)
    ctx.setFillColor(Brand.star.cgColor)
    ctx.fillPath()
  }
}
