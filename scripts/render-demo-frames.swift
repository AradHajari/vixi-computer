// Renders recorded vixi-computer demo frames onto a 1440x900 dark stage with the exact Vixi UI:
// - #ef4036 red frame + layered soft inward glow
// - #0b0b10 dark bottom dock pill ("Vixi is using <App>", Vixi logo, Take control, Stop)
// - Smoothly interpolated #00b8aa -> #5b4ff5 -> #9d90ff gradient cursor arrow, #5b4ff5 label pill,
//   #7c6cff click ripples, and drag/hover halos — exact visual parity with VixiOverlay.swift & vixi-chrome.
import AppKit
import CoreGraphics
import Foundation

struct CursorSample: Decodable {
  let x: Double?
  let y: Double?
  let toX: Double?
  let toY: Double?
  let winWidth: Double?
  let winHeight: Double?
  let label: String
  let action: String?
  let dir: String?
  let live: Bool?
  let seq: Int?
}

struct ShotInput: Decodable {
  let file: String
  let t: Double
  let appName: String
  let width: Double?
  let height: Double?
  let cursor: CursorSample?
}

struct RenderManifest: Decodable {
  let width: Int
  let height: Int
  let fps: Double
  let speed: Double
  let outDir: String
  let shots: [ShotInput]
}

struct ColorRGBA {
  let r: CGFloat
  let g: CGFloat
  let b: CGFloat
  let a: CGFloat
  var cg: CGColor { CGColor(srgbRed: r, green: g, blue: b, alpha: a) }
}

private let cStageBg = ColorRGBA(r: 15/255, g: 17/255, b: 21/255, a: 1)
private let cDockBg = ColorRGBA(r: 11/255, g: 11/255, b: 16/255, a: 0.96)
private let cDockBorder = ColorRGBA(r: 1, g: 1, b: 1, a: 0.14)
private let cLogoRed = ColorRGBA(r: 239/255, g: 64/255, b: 54/255, a: 1)
private let cDanger = ColorRGBA(r: 255/255, g: 99/255, b: 105/255, a: 1)
private let cDangerSoft = ColorRGBA(r: 255/255, g: 99/255, b: 105/255, a: 0.18)
private let cHover = ColorRGBA(r: 1, g: 1, b: 1, a: 0.09)
private let cCurTeal = ColorRGBA(r: 0/255, g: 184/255, b: 170/255, a: 1)
private let cCurIndigo = ColorRGBA(r: 91/255, g: 79/255, b: 245/255, a: 1)
private let cCurLavender = ColorRGBA(r: 157/255, g: 144/255, b: 255/255, a: 1)
private let cCurRipple = ColorRGBA(r: 124/255, g: 108/255, b: 255/255, a: 1)

private func makeArrowPath() -> CGPath {
  let p = CGMutablePath()
  p.move(to: CGPoint(x: 3.6, y: 3.1))
  p.addCurve(to: CGPoint(x: 1.9, y: 4.8), control1: CGPoint(x: 2.5, y: 2.7), control2: CGPoint(x: 1.5, y: 3.7))
  p.addLine(to: CGPoint(x: 8.4, y: 23.8))
  p.addCurve(to: CGPoint(x: 10.7, y: 23.8), control1: CGPoint(x: 8.8, y: 24.9), control2: CGPoint(x: 10.3, y: 24.9))
  p.addLine(to: CGPoint(x: 13.8, y: 15.6))
  p.addLine(to: CGPoint(x: 22.0, y: 12.5))
  p.addCurve(to: CGPoint(x: 22.0, y: 10.2), control1: CGPoint(x: 23.1, y: 12.1), control2: CGPoint(x: 23.1, y: 10.6))
  p.closeSubpath()
  return p
}

private func drawVixiLogo(in ctx: CGContext, rect: CGRect) {
  ctx.saveGState()
  ctx.translateBy(x: rect.minX, y: rect.minY)
  let scale = min(rect.width, rect.height) / 416.0
  ctx.scaleBy(x: scale, y: scale)
  ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
  for r in [
    CGRect(x: 0, y: 0, width: 124, height: 124),
    CGRect(x: 292, y: 0, width: 124, height: 124),
    CGRect(x: 0, y: 292, width: 124, height: 124),
    CGRect(x: 292, y: 292, width: 124, height: 124),
  ] {
    ctx.addPath(CGPath(roundedRect: r, cornerWidth: 30, cornerHeight: 30, transform: nil))
  }
  ctx.fillPath()
  let star = CGMutablePath()
  let c = CGPoint(x: 208, y: 208)
  star.move(to: CGPoint(x: 145, y: 21))
  star.addArc(tangent1End: c, tangent2End: CGPoint(x: 271, y: 21), radius: 11)
  star.addLine(to: CGPoint(x: 271, y: 21))
  star.addArc(tangent1End: CGPoint(x: 271, y: 145), tangent2End: CGPoint(x: 395, y: 145), radius: 51)
  star.addLine(to: CGPoint(x: 395, y: 145))
  star.addArc(tangent1End: c, tangent2End: CGPoint(x: 395, y: 271), radius: 11)
  star.addLine(to: CGPoint(x: 395, y: 271))
  star.addArc(tangent1End: CGPoint(x: 271, y: 271), tangent2End: CGPoint(x: 271, y: 395), radius: 51)
  star.addLine(to: CGPoint(x: 271, y: 395))
  star.addArc(tangent1End: c, tangent2End: CGPoint(x: 145, y: 395), radius: 11)
  star.addLine(to: CGPoint(x: 145, y: 395))
  star.addArc(tangent1End: CGPoint(x: 145, y: 271), tangent2End: CGPoint(x: 21, y: 271), radius: 51)
  star.addLine(to: CGPoint(x: 21, y: 271))
  star.addArc(tangent1End: c, tangent2End: CGPoint(x: 21, y: 145), radius: 11)
  star.addLine(to: CGPoint(x: 21, y: 145))
  star.addArc(tangent1End: CGPoint(x: 145, y: 145), tangent2End: CGPoint(x: 145, y: 21), radius: 51)
  star.closeSubpath()
  ctx.setFillColor(cLogoRed.cg)
  ctx.addPath(star)
  ctx.fillPath()
  ctx.restoreGState()
}

private func drawText(
  _ text: String,
  at origin: CGPoint,
  font: NSFont,
  color: NSColor,
  in ctx: CGContext
) -> CGSize {
  let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color]
  let nsStr = text as NSString
  let size = nsStr.size(withAttributes: attrs)
  let prev = NSGraphicsContext.current
  NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: true)
  nsStr.draw(at: origin, withAttributes: attrs)
  NSGraphicsContext.current = prev
  return size
}

private func measureText(_ text: String, font: NSFont) -> CGSize {
  (text as NSString).size(withAttributes: [.font: font])
}

private func easeOutCubic(_ t: Double) -> Double {
  let u = max(0, min(1, t))
  return 1 - pow(1 - u, 3)
}

private func drawDockPill(in ctx: CGContext, winRect: CGRect, appName: String) {
  let titleFont = NSFont.systemFont(ofSize: 13.5, weight: .semibold)
  let btnFont = NSFont.systemFont(ofSize: 12.5, weight: .medium)
  let title = "Vixi is using \(appName)"
  let titleSz = measureText(title, font: titleFont)
  let takeSz = measureText("Take control", font: btnFont)
  let stopSz = measureText("Stop", font: btnFont)

  let takeW = ceil(takeSz.width) + 24
  let stopW = ceil(stopSz.width) + 24
  let pillH: CGFloat = 44
  let pillW = min(winRect.width - 28, max(300, 16 + 20 + 12 + ceil(titleSz.width) + 14 + takeW + 6 + stopW + 8))
  let px = round(winRect.midX - pillW / 2)
  let py = round(winRect.maxY - pillH - 16)
  let pillRect = CGRect(x: px, y: py, width: pillW, height: pillH)
  let pillPath = CGPath(roundedRect: pillRect, cornerWidth: 22, cornerHeight: 22, transform: nil)

  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: 10), blur: 28, color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.65))
  ctx.setFillColor(cDockBg.cg)
  ctx.addPath(pillPath)
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.setStrokeColor(cDockBorder.cg)
  ctx.setLineWidth(1)
  ctx.addPath(pillPath)
  ctx.strokePath()
  ctx.restoreGState()

  // Logo
  drawVixiLogo(in: ctx, rect: CGRect(x: px + 14, y: py + 12, width: 20, height: 20))

  // Title
  _ = drawText(
    title,
    at: CGPoint(x: px + 44, y: py + (pillH - ceil(titleSz.height)) / 2),
    font: titleFont,
    color: NSColor(srgbRed: 245/255, green: 245/255, blue: 247/255, alpha: 1),
    in: ctx
  )

  // Buttons right-aligned
  let stopRect = CGRect(x: px + pillW - 8 - stopW, y: py + 8, width: stopW, height: 28)
  let takeRect = CGRect(x: stopRect.minX - 6 - takeW, y: py + 8, width: takeW, height: 28)

  ctx.setFillColor(cHover.cg)
  ctx.addPath(CGPath(roundedRect: takeRect, cornerWidth: 14, cornerHeight: 14, transform: nil))
  ctx.fillPath()
  _ = drawText(
    "Take control",
    at: CGPoint(x: takeRect.minX + 12, y: takeRect.minY + (28 - ceil(takeSz.height)) / 2),
    font: btnFont,
    color: NSColor(srgbRed: 245/255, green: 245/255, blue: 247/255, alpha: 1),
    in: ctx
  )

  ctx.setFillColor(cDangerSoft.cg)
  ctx.addPath(CGPath(roundedRect: stopRect, cornerWidth: 14, cornerHeight: 14, transform: nil))
  ctx.fillPath()
  _ = drawText(
    "Stop",
    at: CGPoint(x: stopRect.minX + 12, y: stopRect.minY + (28 - ceil(stopSz.height)) / 2),
    font: btnFont,
    color: NSColor(srgbRed: 1, green: 99/255, blue: 105/255, alpha: 1),
    in: ctx
  )
}

private func drawCursor(
  in ctx: CGContext,
  winRect: CGRect,
  pos: CGPoint,
  label: String,
  action: String,
  rippleProgress: Double?
) {
  let cs = CGColorSpace(name: CGColorSpace.sRGB)!

  // Drag / hover halo
  if action == "drag" || action == "draw" {
    let r: CGFloat = 15
    let haloRect = CGRect(x: pos.x - r, y: pos.y - r, width: r * 2, height: r * 2)
    ctx.saveGState()
    ctx.setFillColor(CGColor(srgbRed: 124/255, green: 108/255, blue: 255/255, alpha: 0.28))
    ctx.fillEllipse(in: haloRect)
    ctx.setStrokeColor(cCurRipple.cg)
    ctx.setLineWidth(2)
    ctx.strokeEllipse(in: haloRect)
    ctx.restoreGState()
  }

  // Click ripple ring (#7c6cff + crisp white outer ring)
  if let rp = rippleProgress, rp >= 0 && rp <= 1 {
    let eased = easeOutCubic(rp)
    let radius = CGFloat(14 * (0.35 + 1.37 * eased))
    let alpha = CGFloat(0.95 * (1 - eased))
    let ring = CGRect(x: pos.x - radius, y: pos.y - radius, width: radius * 2, height: radius * 2)
    ctx.saveGState()
    ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: alpha * 0.65))
    ctx.setLineWidth(4)
    ctx.strokeEllipse(in: ring)
    ctx.setStrokeColor(CGColor(srgbRed: 124/255, green: 108/255, blue: 255/255, alpha: alpha))
    ctx.setLineWidth(2.2)
    ctx.strokeEllipse(in: ring)
    ctx.restoreGState()
  }

  // Gradient Vixi arrow (#00b8aa -> #5b4ff5 -> #9d90ff) with white stroke & drop shadow
  let arrow = makeArrowPath()
  let arrowScale: CGFloat = (action == "drag" || action == "draw") ? 1.05 : 1.15
  ctx.saveGState()
  ctx.translateBy(x: pos.x - 3 * arrowScale, y: pos.y - 3 * arrowScale)
  ctx.scaleBy(x: arrowScale, y: arrowScale)

  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: 3), blur: 6, color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.48))
  ctx.addPath(arrow)
  ctx.setFillColor(cCurIndigo.cg)
  ctx.fillPath()
  ctx.restoreGState()

  ctx.saveGState()
  ctx.addPath(arrow)
  ctx.clip()
  let grad = CGGradient(
    colorsSpace: cs,
    colors: [cCurTeal.cg, cCurIndigo.cg, cCurLavender.cg] as CFArray,
    locations: [0.0, 0.45, 1.0]
  )!
  ctx.drawLinearGradient(grad, start: CGPoint(x: 3, y: 3), end: CGPoint(x: 19, y: 20), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
  ctx.restoreGState()

  ctx.addPath(arrow)
  ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
  ctx.setLineWidth(1.8)
  ctx.setLineJoin(.round)
  ctx.strokePath()
  ctx.restoreGState()

  // Indigo #5b4ff5 label pill
  let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
  if !trimmed.isEmpty {
    let font = NSFont.systemFont(ofSize: 12.5, weight: .semibold)
    let sz = measureText(trimmed, font: font)
    let pillW = min(260, ceil(sz.width) + 22)
    let pillH: CGFloat = 26
    let preferLeft = pos.x + 16 + pillW + 8 > winRect.maxX && pos.x - 12 - pillW >= winRect.minX + 4
    let preferUp = pos.y + 22 + pillH + 8 > winRect.maxY - 64 && pos.y - 16 - pillH >= winRect.minY + 4
    let tx = preferLeft ? (pos.x - pillW - 12) : (pos.x + 16)
    let ty = preferUp ? (pos.y - pillH - 14) : (pos.y + 22)
    let tagRect = CGRect(x: round(tx), y: round(ty), width: pillW, height: pillH)
    let tagPath = CGPath(roundedRect: tagRect, cornerWidth: pillH / 2, cornerHeight: pillH / 2, transform: nil)

    ctx.saveGState()
    ctx.setShadow(offset: CGSize(width: 0, height: 5), blur: 12, color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.48))
    ctx.setFillColor(cCurIndigo.cg)
    ctx.addPath(tagPath)
    ctx.fillPath()
    ctx.restoreGState()

    ctx.saveGState()
    ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 0.32))
    ctx.setLineWidth(1)
    ctx.addPath(tagPath)
    ctx.strokePath()
    ctx.restoreGState()

    _ = drawText(
      trimmed,
      at: CGPoint(x: tagRect.minX + 11, y: tagRect.minY + (pillH - ceil(sz.height)) / 2),
      font: font,
      color: .white,
      in: ctx
    )
  }
}

private func loadCGImage(_ path: String) -> CGImage? {
  guard let img = NSImage(contentsOfFile: path) else { return nil }
  var rect = CGRect(origin: .zero, size: img.size)
  return img.cgImage(forProposedRect: &rect, context: nil, hints: nil)
}

private func saveJPEG(_ image: CGImage, to path: String) {
  let rep = NSBitmapImageRep(cgImage: image)
  if let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.90]) {
    try? data.write(to: URL(fileURLWithPath: path))
  }
}

private func renderFrame(
  width: Int,
  height: Int,
  bgImage: CGImage,
  appName: String,
  cursorPos: CGPoint?,
  cursorLabel: String,
  cursorAction: String,
  rippleProgress: Double?
) -> CGImage? {
  let cs = CGColorSpace(name: CGColorSpace.sRGB)!
  guard let ctx = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: width * 4,
    space: cs,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
  ) else { return nil }

  // Flip coordinate system to top-left origin so geometry matches AppKit/VixiOverlay.
  ctx.translateBy(x: 0, y: CGFloat(height))
  ctx.scaleBy(x: 1, y: -1)

  // Dark stage background
  ctx.setFillColor(cStageBg.cg)
  ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))

  // Fit window image inside (width - 72) x (height - 72)
  let maxW = CGFloat(width - 72)
  let maxH = CGFloat(height - 72)
  let imgW = CGFloat(bgImage.width)
  let imgH = CGFloat(bgImage.height)
  let scale = min(maxW / max(1, imgW), maxH / max(1, imgH))
  let drawW = round(imgW * scale)
  let drawH = round(imgH * scale)
  let drawX = round((CGFloat(width) - drawW) / 2)
  let drawY = round((CGFloat(height) - drawH) / 2)
  let winRect = CGRect(x: drawX, y: drawY, width: drawW, height: drawH)
  let radius: CGFloat = 10
  let clipPath = CGPath(roundedRect: winRect, cornerWidth: radius, cornerHeight: radius, transform: nil)

  // Window drop shadow
  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: 18), blur: 36, color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.6))
  ctx.setFillColor(CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 1))
  ctx.addPath(clipPath)
  ctx.fillPath()
  ctx.restoreGState()

  // Draw window screenshot (flip back locally because CGContext.draw draws upright in standard coords)
  ctx.saveGState()
  ctx.addPath(clipPath)
  ctx.clip()
  ctx.saveGState()
  ctx.translateBy(x: winRect.minX, y: winRect.maxY)
  ctx.scaleBy(x: 1, y: -1)
  ctx.interpolationQuality = .high
  ctx.draw(bgImage, in: CGRect(x: 0, y: 0, width: winRect.width, height: winRect.height))
  ctx.restoreGState()

  // Layered soft inward #ef4036 red glow + crisp 3px border
  let glowSpecs: [(CGFloat, CGFloat, CGFloat)] = [
    (12, 22, 0.05),
    (8, 14, 0.09),
    (4.5, 8, 0.14),
    (2, 4, 0.22),
  ]
  for (inset, lw, alpha) in glowSpecs {
    let r = winRect.insetBy(dx: inset, dy: inset)
    if r.width > 0 && r.height > 0 {
      ctx.setStrokeColor(CGColor(srgbRed: 239/255, green: 64/255, blue: 54/255, alpha: alpha))
      ctx.setLineWidth(lw)
      ctx.addPath(CGPath(roundedRect: r, cornerWidth: max(0, radius - inset * 0.4), cornerHeight: max(0, radius - inset * 0.4), transform: nil))
      ctx.strokePath()
    }
  }
  let borderRect = winRect.insetBy(dx: 1.5, dy: 1.5)
  ctx.setStrokeColor(cLogoRed.cg)
  ctx.setLineWidth(3)
  ctx.addPath(CGPath(roundedRect: borderRect, cornerWidth: max(0, radius - 1.5), cornerHeight: max(0, radius - 1.5), transform: nil))
  ctx.strokePath()

  // Bottom dock pill
  drawDockPill(in: ctx, winRect: winRect, appName: appName)

  // Cursor inside window bounds
  if let cPos = cursorPos {
    let stagePos = CGPoint(x: winRect.minX + cPos.x * winRect.width, y: winRect.minY + cPos.y * winRect.height)
    drawCursor(
      in: ctx,
      winRect: winRect,
      pos: stagePos,
      label: cursorLabel,
      action: cursorAction,
      rippleProgress: rippleProgress
    )
  }
  ctx.restoreGState()

  return ctx.makeImage()
}

// Entrypoint: swift render-demo-frames.swift <manifest.json>
guard CommandLine.arguments.count >= 2 else {
  fputs("usage: render-demo-frames <manifest.json>\n", stderr)
  exit(2)
}

let manifestData = try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let manifest = try JSONDecoder().decode(RenderManifest.self, from: manifestData)
try FileManager.default.createDirectory(atPath: manifest.outDir, withIntermediateDirectories: true)

guard !manifest.shots.isEmpty else { exit(1) }

let tStart = manifest.shots.first!.t
let tEnd = manifest.shots.last!.t + 1.2
let realDuration = max(0.5, tEnd - tStart)
let videoDuration = realDuration / max(0.1, manifest.speed)
let totalFrames = max(2, Int(ceil(videoDuration * manifest.fps)))

// Build cursor keyframe events (normalized 0..1 inside the window)
struct CursorEvent {
  let t: Double
  let nx: Double
  let ny: Double
  let toNx: Double?
  let toNy: Double?
  let label: String
  let action: String
  let live: Bool
  let isClick: Bool
}

var events: [CursorEvent] = []
var lastSeq = -1
for s in manifest.shots {
  guard let c = s.cursor, let cx = c.x, let cy = c.y else { continue }
  let seq = c.seq ?? -1
  if seq != -1 && seq == lastSeq { continue }
  lastSeq = seq
  let w = c.winWidth ?? s.width ?? 1024
  let h = c.winHeight ?? s.height ?? 768
  let nx = max(0.01, min(0.99, cx / max(1, w)))
  let ny = max(0.01, min(0.99, cy / max(1, h)))
  let toNx = c.toX.map { max(0.01, min(0.99, $0 / max(1, w))) }
  let toNy = c.toY.map { max(0.01, min(0.99, $0 / max(1, h))) }
  let act = (c.action ?? "move").lowercased()
  let isClick = act == "click" || act == "double_click" || act == "right_click"
  events.append(CursorEvent(t: s.t, nx: nx, ny: ny, toNx: toNx, toNy: toNy, label: c.label, action: act, live: c.live ?? false, isClick: isClick))
}

var imageCache: [String: CGImage] = [:]
func cachedImage(_ path: String) -> CGImage? {
  if let img = imageCache[path] { return img }
  if imageCache.count > 16 { imageCache.removeAll() }
  if let img = loadCGImage(path) {
    imageCache[path] = img
    return img
  }
  return nil
}

var shotIdx = 0
for f in 0..<totalFrames {
  let realT = tStart + (Double(f) / manifest.fps) * manifest.speed
  while shotIdx + 1 < manifest.shots.count && manifest.shots[shotIdx + 1].t <= realT {
    shotIdx += 1
  }
  let shot = manifest.shots[shotIdx]
  guard let bg = cachedImage(shot.file) else { continue }

  var curPos: CGPoint?
  var curLabel = "Working"
  var curAction = "move"
  var ripple: Double?

  if !events.isEmpty {
    // Find latest event at or before realT
    var evIdx = -1
    for i in 0..<events.count {
      if events[i].t <= realT { evIdx = i } else { break }
    }
    if evIdx >= 0 {
      let cur = events[evIdx]
      let prev = evIdx > 0 ? events[evIdx - 1] : CursorEvent(t: cur.t, nx: 0.92, ny: 0.85, toNx: nil, toNy: nil, label: cur.label, action: "move", live: false, isClick: false)
      let dt = realT - cur.t
      if cur.live, let tnx = cur.toNx, let tny = cur.toNy {
        let nextT = evIdx + 1 < events.count ? events[evIdx + 1].t : cur.t + 0.35
        let segDur = max(0.06, min(1.0, nextT - cur.t))
        let frac = max(0, min(1, dt / segDur))
        curPos = CGPoint(x: cur.nx + (tnx - cur.nx) * frac, y: cur.ny + (tny - cur.ny) * frac)
      } else {
        let glideDur = cur.live ? 0.04 : 0.28
        if dt < glideDur && glideDur > 0 {
          let frac = cur.live ? max(0, min(1, dt / glideDur)) : easeOutCubic(dt / glideDur)
          curPos = CGPoint(x: prev.nx + (cur.nx - prev.nx) * frac, y: prev.ny + (cur.ny - prev.ny) * frac)
        } else {
          curPos = CGPoint(x: cur.nx, y: cur.ny)
          if cur.isClick {
            let rdt = dt - glideDur
            if rdt >= 0 && rdt <= 0.55 {
              ripple = rdt / 0.55
            }
          }
        }
      }
      curLabel = cur.label
      curAction = cur.action
    }
  }

  if let frameImg = renderFrame(
    width: manifest.width,
    height: manifest.height,
    bgImage: bg,
    appName: shot.appName,
    cursorPos: curPos,
    cursorLabel: curLabel,
    cursorAction: curAction,
    rippleProgress: ripple
  ) {
    let outFile = (manifest.outDir as NSString).appendingPathComponent(String(format: "%06d.jpg", f))
    saveJPEG(frameImg, to: outFile)
  }
}
print("rendered \(totalFrames) frames")
