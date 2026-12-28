// The AI cursor: a gradient arrow with a label pill. It rests in the window's bottom-right corner with a status label,
// glides to whatever an action targets, ripples as a click lands, returns to rest, and fades after a few quiet seconds.
// Timings and rules are those of Vixi for Chrome (src/page/overlay.ts), so both tools look the same.
import AppKit

private let restInset: CGFloat = 24
private let arrowReach: CGFloat = 18
/// Below this the label of the resting cursor would lie under the bar, so it rests above the bar.
private let narrowWidth: CGFloat = 800
private let barClearance: CGFloat = 60
private let backDelay = 0.6
private let liveHold = 0.9
private let fadeDelay = 3.0
private let stillDelay = 4.0
private let statusGap = 2.8
private let secondClick = 0.17
/// The driver presses the button about this long after a drag is sent.
private let dragHold = 0.17
/// One frame at 60 Hz: the pen reports its position that often.
private let liveStep = 1.0 / 60
private let repeatBeat = 0.08

final class Cursor {
  let layer = CALayer()
  var strings = Strings()
  /// Of Vixi's bar, in the middle at the bottom.
  var barWidth: CGFloat = 0

  private let halo = CAShapeLayer()
  private let haloRing = CAShapeLayer()
  private let ripple = CALayer()
  private let rippleLine = CAShapeLayer()
  private let rippleRing = CAShapeLayer()
  private let arrow = CALayer()
  private let tag = CALayer()
  private let tagText = CATextLayer()
  private let tagRing = CAShapeLayer()
  private let chevron = CAShapeLayer()
  private let dots = (0..<3).map { _ in CALayer() }

  private var size = CGSize.zero
  private var position: CGPoint?
  private var shown = false
  private var resting = false
  private var timers: [DispatchWorkItem] = []
  private var status: CursorMessage?
  private var statusSince = 0.0
  private var statusAt = -Double.infinity

  /// Pixels to a point on the window's display.
  var scale: CGFloat {
    get { tagText.contentsScale }
    set {
      guard newValue != scale else { return }
      tagText.contentsScale = newValue
      tagText.setNeedsDisplay()
    }
  }

  init() {
    layer.opacity = 0
    layer.actions = Self.still
    buildHalo()
    buildRipple()
    buildArrow()
    buildTag()
    for part in [halo, ripple, arrow, tag] { layer.addSublayer(part) }
  }

  func resize(_ size: CGSize) {
    self.size = size
    if shown && resting { place(rest, over: 0) }
  }

  /// Shows one step. Returns the seconds until the pointer is there, which is when the real input should land.
  func show(_ m: CursorMessage) -> Double {
    cancelTimers()
    let appearing = !shown
    if appearing {
      place(rest, over: 0)
      shown = true
      fade(to: 1)
    }
    guard let at = m.at?.cg.map(clamp) else { return showStatus(m) }

    resting = false
    style(m, resting: false)
    if m.live {
      place(at, over: appearing || Brand.reducedMotion ? 0 : liveStep, timing: Brand.linear)
      flip(at: at)
      after(liveHold) { [self] in returnToRest() }
      return 0
    }

    var total = glide(to: at)
    flip(at: at)
    if [.click, .dblclick, .rightclick].contains(m.action) {
      after(total) { [self] in playClick() }
      // A repeated click on the same spot still gets a beat of its own.
      if total == 0 && !Brand.reducedMotion { total = repeatBeat }
      if m.action == .dblclick { after(total + secondClick) { [self] in playClick() } }
    }
    var lasts = m.action == .dblclick ? secondClick : 0
    if m.action == .drag, let to = m.to?.cg.map(clamp) {
      let leg = min(max(m.ms, 0), 10_000) / 1000
      after(total + dragHold) { [self] in
        place(to, over: leg, timing: Brand.linear)
        flip(at: to)
      }
      lasts = dragHold + leg
    }
    after(total + lasts + backDelay) { [self] in returnToRest() }
    return total
  }

  func hide() {
    cancelTimers()
    status = nil
    guard shown else { return }
    shown = false
    stopLoops()
    fade(to: 0)
  }

  // MARK: Rest

  private var rest: CGPoint {
    CGPoint(
      x: max(0, size.width - restInset - arrowReach),
      y: max(
        0, size.height - restInset - arrowReach - (size.width < narrowWidth ? barClearance : 0)))
  }

  private func showStatus(_ m: CursorMessage) -> Double {
    let now = CACurrentMediaTime()
    // The same words again within the gap are one long step (the engine repeats them while it runs).
    if status?.label != m.label || now - statusAt > statusGap { statusSince = now }
    statusAt = now
    status = m
    let time = glideTime(to: rest)
    settle(m, over: time)
    if m.label != strings.stillWorking {
      after(stillDelay - (now - statusSince)) { [self] in
        var still = m
        still.label = strings.stillWorking
        settle(still, over: 0)
      }
    }
    after(time + fadeDelay) { [self] in hide() }
    return time
  }

  private func returnToRest() {
    let time = glideTime(to: rest)
    settle(status, over: time)
    after(time + fadeDelay) { [self] in hide() }
  }

  private func settle(_ m: CursorMessage?, over time: Double) {
    resting = true
    var words = m ?? CursorMessage(label: strings.working)
    if words.action != .type && words.action != .scroll { words.action = .move }
    style(words, resting: true)
    place(rest, over: time)
  }

  // MARK: Movement

  private func clamp(_ p: CGPoint) -> CGPoint {
    CGPoint(x: min(max(p.x, 0), max(0, size.width - 2)), y: min(max(p.y, 0), max(0, size.height - 2)))
  }

  private static func glideTime(from: CGPoint, to: CGPoint) -> Double {
    let distance = hypot(to.x - from.x, to.y - from.y)
    if Brand.reducedMotion || distance < 2 { return 0 }
    return min(max(0.26 + distance * 0.00035, 0.26), 0.45)
  }

  private func glideTime(to p: CGPoint) -> Double {
    position.map { Self.glideTime(from: $0, to: p) } ?? 0
  }

  private func glide(to p: CGPoint) -> Double {
    let time = glideTime(to: p)
    place(p, over: time)
    return time
  }

  private func place(
    _ p: CGPoint, over time: Double, timing: CAMediaTimingFunction = Brand.glide
  ) {
    let from = layer.presentation()?.position ?? layer.position
    layer.removeAnimation(forKey: "place")
    layer.position = p
    position = p
    guard time > 0 else { return }
    let move = CABasicAnimation(keyPath: "position")
    move.fromValue = from
    move.duration = time
    move.timingFunction = timing
    layer.add(move, forKey: "place")
  }

  private func fade(to opacity: Float) {
    let from = layer.presentation()?.opacity ?? layer.opacity
    layer.opacity = opacity
    let change = CABasicAnimation(keyPath: "opacity")
    change.fromValue = from
    change.duration = Brand.reducedMotion ? 0.12 : 0.26
    change.timingFunction = Brand.easeOut
    layer.add(change, forKey: "fade")
  }

  private func after(_ delay: Double, _ work: @escaping () -> Void) {
    guard delay > 0 else { return work() }
    let item = DispatchWorkItem(block: work)
    timers.append(item)
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
  }

  private func cancelTimers() {
    for timer in timers { timer.cancel() }
    timers = []
  }

  // MARK: Look

  /// Layers change without Core Animation's implicit fades: every motion here is explicit.
  private static let still: [String: CAAction] = Dictionary(
    uniqueKeysWithValues: [
      "position", "bounds", "opacity", "transform", "hidden", "contents", "path", "string",
      "backgroundColor", "strokeColor", "fillColor", "lineDashPattern", "anchorPoint",
    ].map { ($0, NSNull()) })

  private func circle(_ line: CAShapeLayer, color: NSColor, width: CGFloat, inset: CGFloat) {
    line.path = CGPath(
      ellipseIn: CGRect(x: -14, y: -14, width: 28, height: 28).insetBy(dx: inset, dy: inset),
      transform: nil)
    line.fillColor = nil
    line.strokeColor = color.cgColor
    line.lineWidth = width
    line.actions = Self.still
  }

  private func buildHalo() {
    circle(halo, color: Brand.teal, width: 2, inset: 1)
    circle(haloRing, color: .white.withAlphaComponent(0.5), width: 1, inset: -0.5)
    halo.addSublayer(haloRing)
    halo.opacity = 0
  }

  private func buildRipple() {
    circle(rippleLine, color: Brand.ripple, width: 2, inset: 1)
    circle(rippleRing, color: .white.withAlphaComponent(0.6), width: 1, inset: -0.5)
    ripple.addSublayer(rippleRing)
    ripple.addSublayer(rippleLine)
    ripple.opacity = 0
    ripple.actions = Self.still
  }

  private func buildArrow() {
    let box = CGRect(x: 0, y: 0, width: 24, height: 24)
    arrow.bounds = box
    arrow.anchorPoint = CGPoint(x: 3.0 / 24, y: 3.0 / 24)
    arrow.actions = Self.still
    for (radius, y, opacity) in [(5.0, 5.0, 0.28), (0.75, 1.0, 0.4)] {
      let shadow = CALayer()
      shadow.shadowPath = Brand.arrow.copy(
        strokingWithWidth: 1.8, lineCap: .round, lineJoin: .round, miterLimit: 10
      ).union(Brand.arrow)
      shadow.shadowColor = NSColor.black.cgColor
      shadow.shadowOpacity = Float(opacity)
      shadow.shadowRadius = radius
      shadow.shadowOffset = CGSize(width: 0, height: y)
      arrow.addSublayer(shadow)
    }
    let gradient = CAGradientLayer()
    gradient.frame = box
    gradient.colors = [Brand.teal.cgColor, Brand.indigo.cgColor, Brand.lavender.cgColor]
    gradient.locations = [0, 0.45, 1]
    gradient.startPoint = CGPoint(x: 3.0 / 24, y: 3.0 / 24)
    gradient.endPoint = CGPoint(x: 19.0 / 24, y: 20.0 / 24)
    let mask = CAShapeLayer()
    mask.path = Brand.arrow
    gradient.mask = mask
    let edge = CAShapeLayer()
    edge.path = Brand.arrow
    edge.fillColor = nil
    edge.strokeColor = NSColor.white.cgColor
    edge.lineWidth = 1.8
    edge.lineJoin = .round
    arrow.addSublayer(gradient)
    arrow.addSublayer(edge)
  }

  private static let font = NSFont.systemFont(ofSize: 12, weight: .semibold)

  private func buildTag() {
    tag.anchorPoint = .zero
    tag.backgroundColor = Brand.indigo.cgColor
    tag.shadowColor = NSColor.black.cgColor
    tag.shadowOpacity = 0.5
    tag.shadowRadius = 9
    tag.shadowOffset = CGSize(width: 0, height: 6)
    tag.actions = Self.still
    tagRing.fillColor = nil
    tagRing.strokeColor = NSColor.white.withAlphaComponent(0.3).cgColor
    tagRing.lineWidth = 1
    tagRing.actions = Self.still
    tagText.font = Self.font
    tagText.fontSize = Self.font.pointSize
    tagText.foregroundColor = NSColor.white.cgColor
    tagText.truncationMode = .end
    tagText.actions = Self.still
    chevron.bounds = CGRect(x: 0, y: 0, width: 12, height: 12)
    chevron.path = Brand.chevron
    chevron.fillColor = nil
    chevron.strokeColor = NSColor.white.cgColor
    chevron.lineWidth = 1.8
    chevron.lineCap = .round
    chevron.lineJoin = .round
    chevron.actions = Self.still
    for dot in dots {
      dot.bounds = CGRect(x: 0, y: 0, width: 3, height: 3)
      dot.cornerRadius = 1.5
      dot.backgroundColor = NSColor.white.cgColor
      dot.actions = Self.still
    }
    for part in [tagRing, tagText, chevron] + dots { tag.addSublayer(part) }
  }

  private func style(_ m: CursorMessage, resting: Bool) {
    stopLoops()
    let dragging = !resting && m.action == .drag
    let hovering = !resting && m.action == .hover
    halo.opacity = dragging || hovering ? 0.9 : 0
    halo.strokeColor = (dragging ? Brand.ripple : Brand.teal).cgColor
    halo.fillColor = dragging ? Brand.ripple.withAlphaComponent(0.28).cgColor : nil
    arrow.transform = dragging ? CATransform3DMakeScale(0.9, 0.9, 1) : CATransform3DIdentity
    rippleLine.lineDashPattern = m.action == .rightclick ? [4, 3] : nil
    if hovering { loop(halo, "opacity", from: 0.45, to: 0.9, half: 0.6) }
    write(m.label, typing: m.action == .type, scroll: m.action == .scroll ? m.up : nil)
    if resting { placeTag(left: true, y: -2) }
  }

  /// Lays the pill out: chevron, words, typing dots.
  private func write(_ label: String, typing: Bool, scroll up: Bool?) {
    let words = String(label.prefix(120))
    tag.isHidden = words.isEmpty
    guard !words.isEmpty else { return }
    let side: CGFloat = 10
    let gap: CGFloat = 5
    let chevronWidth = up == nil ? 0 : 12 + gap
    let dotsWidth: CGFloat = typing ? gap + 13 : 0
    let measured = (words as NSString).size(withAttributes: [.font: Self.font])
    let textWidth = min(ceil(measured.width) + 1, 280 - 2 * side - chevronWidth - dotsWidth)
    let box = CGRect(
      x: 0, y: 0, width: max(24, 2 * side + chevronWidth + textWidth + dotsWidth), height: 22)
    tag.bounds = box
    tag.cornerRadius = 11
    let shadowRect = box.insetBy(dx: 4, dy: 4)
    let shadowR = max(0, min(7, shadowRect.width / 2, shadowRect.height / 2))
    tag.shadowPath = CGPath(
      roundedRect: shadowRect, cornerWidth: shadowR, cornerHeight: shadowR, transform: nil)
    let ringRect = box.insetBy(dx: -0.5, dy: -0.5)
    let ringR = max(0, min(11.5, ringRect.width / 2, ringRect.height / 2))
    tagRing.path = CGPath(
      roundedRect: ringRect, cornerWidth: ringR, cornerHeight: ringR, transform: nil)
    tagText.string = words
    tagText.frame = CGRect(
      x: side + chevronWidth, y: (22 - ceil(measured.height)) / 2, width: textWidth,
      height: ceil(measured.height))
    chevron.isHidden = up == nil
    chevron.position = CGPoint(x: side + 6, y: 11)
    chevron.transform = up == true ? CATransform3DMakeRotation(.pi, 0, 0, 1) : CATransform3DIdentity
    if up != nil { loop(chevron, "position.y", from: 10, to: 13, half: 0.4) }
    for (i, dot) in dots.enumerated() {
      dot.isHidden = !typing
      dot.opacity = Brand.reducedMotion ? 0.8 : 0.35
      dot.position = CGPoint(x: side + chevronWidth + textWidth + gap + 1.5 + CGFloat(i) * 5, y: 11)
      if typing { loop(dot, "opacity", from: 0.35, to: 1, half: 0.5, delay: Double(i) * 0.15) }
    }
  }

  private func placeTag(left: Bool, y: CGFloat) {
    tag.position = CGPoint(x: left ? -10 - tag.bounds.width : 14, y: y)
  }

  /// At a target the label goes to the side with room: left near the right edge, above near the bottom and the bar, which
  /// would lie over it.
  private func flip(at p: CGPoint) {
    let (w, h) = (tag.bounds.width, tag.bounds.height)
    let left = p.x + 14 + w + 8 > size.width && p.x - 10 - w >= 4
    let middle = p.x + (left ? -10 - w / 2 : 14 + w / 2)
    let isAtBar = abs(middle - size.width / 2) < (w + barWidth) / 2
    let above = p.y + 20 + h + 8 > size.height - (isAtBar ? barClearance : 0) && p.y - 14 - h >= 4
    placeTag(left: left, y: above ? -14 - h : 20)
  }

  private func playClick() {
    guard !Brand.reducedMotion else { return }
    let grow = CABasicAnimation(keyPath: "transform.scale")
    grow.fromValue = 0.35
    grow.toValue = 1.7
    let vanish = CABasicAnimation(keyPath: "opacity")
    vanish.fromValue = 0.95
    vanish.toValue = 0
    let both = CAAnimationGroup()
    both.animations = [grow, vanish]
    both.duration = 0.65
    both.timingFunction = Brand.easeOut
    ripple.add(both, forKey: "click")
    let press = CAKeyframeAnimation(keyPath: "transform.scale")
    press.values = [1, 0.82, 1]
    press.keyTimes = [0, 0.4, 1]
    press.duration = 0.26
    press.timingFunction = Brand.easeOut
    arrow.add(press, forKey: "press")
  }

  /// Looping motion, only ever on a visible cursor: a hidden one must not keep the compositor busy.
  private func loop(
    _ layer: CALayer, _ key: String, from: CGFloat, to: CGFloat, half: Double, delay: Double = 0
  ) {
    guard !Brand.reducedMotion else { return }
    let swing = CABasicAnimation(keyPath: key)
    swing.fromValue = from
    swing.toValue = to
    swing.duration = half
    swing.autoreverses = true
    swing.repeatCount = .infinity
    swing.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    if delay > 0 {
      swing.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + delay
    }
    layer.add(swing, forKey: "loop")
  }

  private func stopLoops() {
    for part in [halo, chevron] + dots { part.removeAnimation(forKey: "loop") }
  }
}

extension CursorMessage {
  fileprivate init(label: String) { self.label = label }
}
