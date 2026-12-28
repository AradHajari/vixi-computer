// The red edge around the window: a steady line and a soft inner glow while Vixi is acting. It never animates in a loop.
import AppKit

final class Outline {
  let layer = CALayer()
  private let line = CAShapeLayer()
  private let glow = CALayer()
  private let radius: CGFloat

  init(radius: CGFloat) {
    self.radius = radius
    layer.masksToBounds = true
    layer.cornerRadius = radius
    glow.shadowColor = Brand.star.cgColor
    glow.shadowOpacity = 0.4
    glow.shadowRadius = 14
    glow.shadowOffset = .zero
    line.fillColor = nil
    line.strokeColor = Brand.star.cgColor
    line.lineWidth = 3
    layer.addSublayer(glow)
    layer.addSublayer(line)
  }

  func resize(_ size: CGSize) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    let box = CGRect(origin: .zero, size: size)
    layer.frame = box
    line.frame = box
    let strokeRect = box.insetBy(dx: 1.5, dy: 1.5)
    if strokeRect.width > 0, strokeRect.height > 0 {
      let r = max(0, min(radius - 1.5, strokeRect.width / 2, strokeRect.height / 2))
      line.path = CGPath(roundedRect: strokeRect, cornerWidth: r, cornerHeight: r, transform: nil)
    } else {
      line.path = nil
    }
    // An inner shadow is the shadow of a frame around the window: a wide ring with the window cut out of it.
    glow.frame = box
    let holeRect = box.insetBy(dx: 4, dy: 4)
    if holeRect.width > 0, holeRect.height > 0 {
      let hr = max(0, min(radius - 4, holeRect.width / 2, holeRect.height / 2))
      let hole = CGPath(roundedRect: holeRect, cornerWidth: hr, cornerHeight: hr, transform: nil)
      glow.shadowPath = CGPath(rect: box.insetBy(dx: -40, dy: -40), transform: nil).subtracting(hole)
    } else {
      glow.shadowPath = nil
    }
    CATransaction.commit()
  }

  func show(_ state: OverlayState) {
    CATransaction.begin()
    CATransaction.setAnimationDuration(Brand.reducedMotion ? 0 : 0.32)
    CATransaction.setAnimationTimingFunction(Brand.easeOut)
    layer.opacity = state == .active ? 1 : state == .idle ? 0.45 : 0
    glow.opacity = state == .active ? 1 : 0
    CATransaction.commit()
  }
}
