// What a window looks like on the screen, for the live preview: the window with the app's sheets and menus on it, and Vixi's
// own border, cursor and bar over it, as the window server draws them, whatever else covers the window, and also where it
// reaches over the edge of the screen. One snapshot has them all, so they always belong together.
import AppKit
import ImageIO

struct Look {
  struct Request: Decodable {
    let pid: pid_t
    let windowId: CGWindowID
    /// The overlay's process.
    let overlay: pid_t?
    /// What the asker has: it wants to know when that is no longer how the window looks.
    let hash: String?
    let sharp: Bool?
    let ms: Double
    /// The most pixels across that somebody can see. While things move, more would only make it slower.
    let px: Double?
  }

  /// Between two pictures: nobody sees more than this.
  private static let frame = 0.033
  /// Between two snapshots that look the same: just after something moved, and later.
  private static let (moving, resting) = (0.016, 0.1)
  /// How long the window has to look the same before the picture with every pixel is worth its size.
  private static let still = 0.6
  private static let maxSize = 2_200_000
  /// What each window looked like last, and since when.
  private static var last: [CGWindowID: (hash: UInt64, since: Double)] = [:]
  private static let lock = NSLock()

  /// Waits until the window looks different, at the latest until `ms` have passed.
  static func answer(_ request: Request, isGone: () -> Bool) -> [String: Any?] {
    let start = CACurrentMediaTime()
    let end = start + min(request.ms, 5000) / 1000
    while !isGone() {
      guard let info = SkyLight.info(of: request.windowId),
        info[kCGWindowOwnerPID as String] as? pid_t == request.pid
      else {
        lock.withLock { last[request.windowId] = nil }
        return ["gone": true]
      }
      let now = CACurrentMediaTime()
      // One that is out may be closed, or on its way to full screen. If it does not come back, the overlay tells the daemon.
      let shot = SkyLight.isKept(request.windowId, pid: request.pid) ? Shot(info, request) : nil
      // Behind the lock screen there is nothing to see, and nobody to say that it may be shown. It may have come up just now.
      guard isLocked == false else { return ["locked": true] }
      guard let shot, shot.isWhole else {
        // Somebody who does not wait gets a picture too when one more look is all it takes.
        if now >= (shot == nil ? end : max(end, start + resting)) { break }
        Thread.sleep(forTimeInterval: shot == nil ? resting : moving)
        continue
      }
      let since = lock.withLock {
        let before = last[request.windowId]
        let since = before?.hash == shot.hash ? before!.since : now
        last[request.windowId] = (shot.hash, since)
        return since
      }
      let hash = String(shot.hash, radix: 36)
      let isSame = hash == request.hash
      let isSharp = isSame && request.sharp != true && now - since >= still
      if !isSame || isSharp || now >= end {
        var answer: [String: Any?] = [
          "title": shot.title, "hash": hash, "width": shot.width, "corner": shot.corner,
          "document": Focus.document(pid: request.pid, window: request.windowId),
        ]
        if !isSame { Thread.sleep(forTimeInterval: max(0, start + frame - CACurrentMediaTime())) }
        answer["sharp"] = isSame && (isSharp || request.sharp == true)
        if isSharp || !isSame, let picture = shot.picture(isSharp: isSharp, px: request.px) {
          answer["mime"] = picture.mime
          answer["data"] = picture.data.base64EncodedString()
        }
        return answer
      }
      // A very large window takes longer to look at than the time between two frames.
      Thread.sleep(forTimeInterval: now - since < still ? max(moving, CACurrentMediaTime() - now) : resting)
    }
    return [:]
  }

  /// The window with what belongs to it, and nothing else: another window of the same app is not Vixi's to show.
  private struct Shot {
    let title: String?
    let hash: UInt64
    /// In points.
    let width: Double
    /// It is all in the picture. When it moves meanwhile, macOS may draw it beside its place, or nobody knows where it is.
    let isWhole: Bool
    private let image: CGImage
    private let bytes: CFData

    init?(_ info: [String: Any], _ request: Request) {
      let isHere = info[kCGWindowIsOnscreen as String] as? Bool == true
      // On a Space the user is not in there is no telling what is above it.
      let list: CGWindowListOption = isHere ? [.optionOnScreenAboveWindow, .optionIncludingWindow] : .optionAll
      let all = CGWindowListCopyWindowInfo(list, isHere ? request.windowId : 0) as? [[String: Any]] ?? []
      // The window may be on the move. What is on it is told from where all of them are at the same moment.
      guard let frame = Self.frame(of: request.windowId, in: all) ?? Self.frame(info) else { return nil }
      let attached = SkyLight.attached(to: request.windowId)
      let menu = Int(CGWindowLevelForKey(.popUpMenuWindow))
      let layer = info[kCGWindowLayer as String] as? Int
      var own: [CGWindowID] = []
      var panels: [CGWindowID] = []
      // Nothing says whose window a menu is on. It is the front one's: with another one of the app above, none is shown.
      var hasMenus = isHere
      // From the window up: its sheets and popovers, the app's menu on it, and what Vixi draws over it, which has its name.
      for part in all.reversed() {
        guard let id = part[kCGWindowNumber as String] as? CGWindowID, id != request.windowId, let box = Self.frame(part)
        else { continue }
        // What lies beside the window would only make the picture larger.
        let isOnIt = frame.intersects(box)
        let owner = part[kCGWindowOwnerPID as String] as? pid_t
        let level = part[kCGWindowLayer as String] as? Int
        if let owner, owner == request.overlay {
          if part[kCGWindowName as String] as? String == "vixi:\(request.windowId)", isOnIt { panels.append(id) }
        } else if attached.contains(id) {
          if isOnIt { own.append(id) }
        } else if owner == request.pid, level == layer {
          hasMenus = false
        } else if owner == request.pid, level == menu, hasMenus, isOnIt {
          own.append(id)
        }
      }
      if !isHere { (own, panels) = (own.filter(SkyLight.isOpen), panels.filter(SkyLight.isOpen)) }
      // Quartz wants bare numbers, the front one first.
      var ids = ([request.windowId] + own + panels).reversed().map { UnsafeRawPointer(bitPattern: UInt($0)) }
      guard let windows = CFArrayCreate(nil, &ids, ids.count, nil), let before = Place(request.windowId, windows),
        // Without bounds macOS draws the windows themselves. With them it would be a part of the screen, and nothing of a
        // window that reaches over its edge.
        let picture = CGImage(
          windowListFromArrayScreenBounds: .null, windowArray: windows, imageOption: [.boundsIgnoreFraming, .bestResolution]),
        let after = Place(request.windowId, windows)
      else { return nil }
      // The border follows the window a moment later. How large the picture is says where they were in it.
      let place = before.isOf(picture) ? before : after
      guard let image = place.window(in: picture),
        image.width > 1, image.bitsPerPixel == 32, let bytes = image.dataProvider?.data
      else { return nil }
      title = info[kCGWindowName as String] as? String
      width = place.window.width
      self.image = image
      self.bytes = bytes
      hash = Self.hash(bytes, seed: UInt64(image.width) << 32 | UInt64(image.height))
      let stands = {
        Thread.sleep(forTimeInterval: moving)
        return Place(request.windowId, windows) == before
      }
      // Of a window that slides in with its Space macOS may draw a part beside its place. Few have an empty edge at rest.
      isWhole = place.isOf(picture) && (!Self.hasEmptyEdge(image, bytes) || stands())
    }

    private static func frame(_ info: [String: Any]) -> CGRect? {
      (info[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) }
    }

    private static func frame(of window: CGWindowID, in all: [[String: Any]]) -> CGRect? {
      all.first { $0[kCGWindowNumber as String] as? CGWindowID == window }.flatMap(frame)
    }

    /// Where the window is in the picture of all that belongs to it. A sheet, a popover or a menu may reach over its edges.
    private struct Place: Equatable {
      let origin: CGPoint
      let whole: CGSize
      let window: CGRect

      init?(_ window: CGWindowID, _ windows: CFArray) {
        let all = CGWindowListCreateDescriptionFromArray(windows) as? [[String: Any]] ?? []
        guard let place = frame(of: window, in: all) else { return nil }
        let whole = all.compactMap(frame).reduce(place) { $0.union($1) }
        origin = whole.origin
        self.whole = whole.size
        self.window = place.offsetBy(dx: -whole.minX, dy: -whole.minY)
      }

      /// A point has one, two or three whole pixels.
      func isOf(_ picture: CGImage) -> Bool {
        let scale = (Double(picture.width) / whole.width).rounded()
        return abs(whole.width * scale - Double(picture.width)) <= 1 && abs(whole.height * scale - Double(picture.height)) <= 1
      }

      func window(in picture: CGImage) -> CGImage? {
        guard window.size != whole else { return picture }
        let scale = Double(picture.width) / whole.width
        let at = CGPoint(x: (window.minX * scale).rounded(), y: (window.minY * scale).rounded())
        let size = CGSize(width: (window.width * scale).rounded(), height: (window.height * scale).rounded())
        // It gets pixels of its own: a part of an image still has the bytes of all of it.
        guard let part = picture.cropping(to: CGRect(origin: at, size: size)),
          let space = picture.colorSpace ?? CGColorSpace(name: CGColorSpace.sRGB),
          let context = CGContext(
            data: nil, width: part.width, height: part.height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
            bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
        else { return nil }
        context.setBlendMode(.copy)
        context.draw(part, in: CGRect(x: 0, y: 0, width: part.width, height: part.height))
        return context.makeImage()
      }
    }

    /// Whether two pictures are the same, in the time of one more look at them.
    private static func hash(_ bytes: CFData, seed: UInt64) -> UInt64 {
      let raw = UnsafeRawPointer(CFDataGetBytePtr(bytes)!)
      var sum = SIMD4<UInt64>(seed, 2, 3, 4)
      for at in stride(from: 0, through: CFDataGetLength(bytes) - 32, by: 32) {
        sum = (sum ^ raw.loadUnaligned(fromByteOffset: at, as: SIMD4<UInt64>.self)) &* 0x100_0000_01b3 &+ (sum &>> 29)
      }
      return (sum[0] ^ sum[1] &* 31) &+ (sum[2] ^ sum[3] &* 17) &* 0x9e37_79b9_7f4a_7c15
    }

    /// The radius of the window's corners, as a part of its width: a JPEG knows no transparency.
    var corner: Double {
      let most = min(image.width, image.height, 200)
      // A circle in a corner leaves this much of its radius free on the diagonal. macOS's corners are not quite circles: a
      // pixel more, and nothing of what is behind the window is left.
      let free = (0..<most).first { Self.alpha(image, bytes, $0, $0) == 255 } ?? 0
      return free == 0 ? 0 : Double(free + 1) / 0.293 / Double(image.width)
    }

    /// Nothing at all in the middle of an edge.
    private static func hasEmptyEdge(_ image: CGImage, _ bytes: CFData) -> Bool {
      let (right, bottom) = (image.width - 1, image.height - 1)
      return [(0, bottom / 2), (right, bottom / 2), (right / 2, 0), (right / 2, bottom)].contains { alpha(image, bytes, $0, $1) == 0 }
    }

    private static func alpha(_ image: CGImage, _ bytes: CFData, _ x: Int, _ y: Int) -> UInt8 {
      let isFirst = image.byteOrderInfo != .order32Little && [.premultipliedFirst, .first].contains(image.alphaInfo)
      return CFDataGetBytePtr(bytes)![y * image.bytesPerRow + x * 4 + (isFirst ? 0 : 3)]
    }

    func picture(isSharp: Bool, px: Double?) -> (mime: String, data: Data)? {
      let image = isSharp ? image : reduced(to: px ?? .infinity)
      // A PNG of a very large window takes a second to make, and is then too large.
      if isSharp, image.width * image.height < 9_000_000, let png = encode(image, "public.png", 1), png.count <= maxSize {
        return ("image/png", png)
      }
      // Too large even so: a sharp one is not sent, and the one that is out has to do.
      for quality in isSharp ? [0.98] : [0.9, 0.7, 0.4] {
        if let jpeg = encode(image, "public.jpeg", quality), jpeg.count <= maxSize { return ("image/jpeg", jpeg) }
      }
      return nil
    }

    /// With at most `px` across.
    private func reduced(to px: Double) -> CGImage {
      let scale = px / Double(image.width)
      guard scale < 1,
        let space = CGColorSpace(name: CGColorSpace.sRGB),
        let context = CGContext(
          data: nil, width: Int(px), height: max(1, Int((Double(image.height) * scale).rounded())), bitsPerComponent: 8, bytesPerRow: 0,
          space: image.colorSpace ?? space,
          bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue)
      else { return image }
      context.interpolationQuality = .medium
      context.draw(image, in: CGRect(x: 0, y: 0, width: context.width, height: context.height))
      return context.makeImage() ?? image
    }

    private func encode(_ image: CGImage, _ type: String, _ quality: Double) -> Data? {
      let data = NSMutableData()
      guard let out = CGImageDestinationCreateWithData(data, type as CFString, 1, nil) else { return nil }
      CGImageDestinationAddImage(
        out, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
      return CGImageDestinationFinalize(out) ? data as Data : nil
    }
  }
}
