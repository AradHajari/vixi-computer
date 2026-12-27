// What a window looks like on the screen, for the live preview: the window with the app's sheets and menus on it, and Vixi's
// own border, cursor and bar over it, as the window server draws them, whatever else covers the window. One snapshot has them
// all, so they always belong together.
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
  }

  /// Between two pictures: nobody sees more than this.
  private static let frame = 0.033
  /// Between two snapshots that look the same: just after something moved, and later.
  private static let (moving, resting) = (0.008, 0.1)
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
      guard
        let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], request.windowId) as? [[String: Any]])?
          .first, info[kCGWindowOwnerPID as String] as? pid_t == request.pid
      else {
        lock.withLock { last[request.windowId] = nil }
        return ["gone": true]
      }
      let now = CACurrentMediaTime()
      guard let shot = Shot(info, request) else {
        if now >= end { break }
        Thread.sleep(forTimeInterval: resting)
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
        var answer: [String: Any?] = ["title": shot.title, "hash": hash, "corner": shot.corner]
        if !isSame { Thread.sleep(forTimeInterval: max(0, start + frame - CACurrentMediaTime())) }
        answer["sharp"] = isSame && (isSharp || request.sharp == true)
        if isSharp || !isSame, let picture = shot.picture(isSharp: isSharp) {
          answer["mime"] = picture.mime
          answer["data"] = picture.data.base64EncodedString()
        }
        return answer
      }
      Thread.sleep(forTimeInterval: now - since < still ? moving : resting)
    }
    return [:]
  }

  /// The window, what of its app and of the overlay lies on it, and nothing else.
  private struct Shot {
    let title: String?
    let hash: UInt64
    private let image: CGImage
    private let bytes: CFData

    init?(_ info: [String: Any], _ request: Request) {
      guard let frame = Self.frame(info) else { return nil }
      let above =
        CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], request.windowId) as? [[String: Any]] ?? []
      let attached = SkyLight.attached(to: request.windowId)
      let layer = info[kCGWindowLayer as String] as? Int
      let menu = Int(CGWindowLevelForKey(.popUpMenuWindow))
      let near = frame.insetBy(dx: -8, dy: -8)
      var isOver = true
      // From the window up. Vixi's panels lie right on it and on the app's own windows inside it, as Session.stack puts them.
      let parts = above.reversed().compactMap { part -> CGWindowID? in
        guard let id = part[kCGWindowNumber as String] as? CGWindowID, let box = Self.frame(part) else { return nil }
        let owner = part[kCGWindowOwnerPID as String] as? pid_t
        let level = part[kCGWindowLayer as String] as? Int
        let isInside = near.contains(box) && (owner == request.overlay || owner == request.pid && level == layer)
        let isAttached = attached.contains(id)
        let isMenu = owner == request.pid && level == menu && near.intersects(box)
        isOver = isOver && (isInside || isAttached)
        return isOver || isAttached || isMenu ? id : nil
      }
      // Quartz wants bare numbers, the front one first.
      var ids = ([request.windowId] + parts).reversed().map { UnsafeRawPointer(bitPattern: UInt($0)) }
      guard let windows = CFArrayCreate(nil, &ids, ids.count, nil),
        let image = CGImage(
          windowListFromArrayScreenBounds: frame, windowArray: windows,
          imageOption: [.boundsIgnoreFraming, .bestResolution]),
        image.width > 1, image.bitsPerPixel == 32, let bytes = image.dataProvider?.data
      else { return nil }
      title = info[kCGWindowName as String] as? String
      self.image = image
      self.bytes = bytes
      hash = Self.hash(bytes)
    }

    private static func frame(_ info: [String: Any]) -> CGRect? {
      (info[kCGWindowBounds as String] as? NSDictionary).flatMap { CGRect(dictionaryRepresentation: $0) }
    }

    /// Whether two pictures are the same, in the time of one more look at them.
    private static func hash(_ bytes: CFData) -> UInt64 {
      let count = CFDataGetLength(bytes) / 32
      return CFDataGetBytePtr(bytes).withMemoryRebound(to: SIMD4<UInt64>.self, capacity: count) { words in
        var sum = SIMD4<UInt64>(1, 2, 3, 4)
        for i in 0..<count { sum = (sum ^ words[i]) &* 0x100_0000_01b3 &+ (sum &>> 29) }
        return (sum[0] ^ sum[1] &* 31) &+ (sum[2] ^ sum[3] &* 17) &* 0x9e37_79b9_7f4a_7c15
      }
    }

    /// The radius of the window's corners, as a part of its width: a JPEG knows no transparency.
    var corner: Double {
      let pointer = CFDataGetBytePtr(bytes)!
      let isAlphaFirst = image.byteOrderInfo != .order32Little && [.premultipliedFirst, .first].contains(image.alphaInfo)
      let alpha = isAlphaFirst ? 0 : 3
      let most = min(image.width, image.height, 200)
      // A circle in a corner leaves this much of its radius free on the diagonal.
      let free = (0..<most).first { pointer[$0 * image.bytesPerRow + $0 * 4 + alpha] >= 128 } ?? 0
      return Double(free) / 0.293 / Double(image.width)
    }

    func picture(isSharp: Bool) -> (mime: String, data: Data)? {
      if isSharp {
        if let png = encode("public.png", 1), png.count <= maxSize { return ("image/png", png) }
        // Too large even so: the one that is out has to do.
        guard let jpeg = encode("public.jpeg", 0.98), jpeg.count <= maxSize else { return nil }
        return ("image/jpeg", jpeg)
      }
      return encode("public.jpeg", 0.9).map { ("image/jpeg", $0) }
    }

    private func encode(_ type: String, _ quality: Double) -> Data? {
      let data = NSMutableData()
      guard let out = CGImageDestinationCreateWithData(data, type as CFString, 1, nil) else { return nil }
      CGImageDestinationAddImage(
        out, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
      return CGImageDestinationFinalize(out) ? data as Data : nil
    }
  }
}
