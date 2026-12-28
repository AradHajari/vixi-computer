// What of the overlay is seen, and whether its window is under it at that moment.
import AppKit
import ScreenCaptureKit

/// The window server, asked by the check itself.
enum Desk {
  private static let handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
  private static func symbol<T>(_ name: String, as type: T.Type) -> T { unsafeBitCast(dlsym(handle, name), to: type) }
  private static let connection = SkyLight.mainConnection!()
  private static let query = symbol(
    "SLSWindowQueryWindows", as: (@convention(c) (Int32, CFArray, Int32) -> Unmanaged<CFTypeRef>).self)
  private static let answer = symbol(
    "SLSWindowQueryResultCopyWindows", as: (@convention(c) (CFTypeRef) -> Unmanaged<CFTypeRef>).self)
  private static let next = symbol("SLSWindowIteratorAdvance", as: (@convention(c) (CFTypeRef) -> Bool).self)
  private static let number = symbol("SLSWindowIteratorGetWindowID", as: (@convention(c) (CFTypeRef) -> UInt32).self)
  private static let bounds = symbol("SLSWindowIteratorGetBounds", as: (@convention(c) (CFTypeRef) -> CGRect).self)
  private static let screenRect = symbol("SLSWindowIteratorGetScreenRect", as: (@convention(c) (CFTypeRef) -> CGRect).self)
  private static let alpha = symbol("SLSWindowIteratorGetAlpha", as: (@convention(c) (CFTypeRef) -> Float).self)
  private static let attributes = symbol("SLSWindowIteratorGetAttributes", as: (@convention(c) (CFTypeRef) -> UInt64).self)
  private static let kindsOfSpaces = symbol(
    "SLSWindowIteratorGetSpaceTypeMask", as: (@convention(c) (CFTypeRef) -> UInt64).self)
  private static let spaces = symbol(
    "SLSCopySpacesForWindows", as: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)
  private static let displays = symbol(
    "SLSCopyManagedDisplaySpaces", as: (@convention(c) (Int32) -> Unmanaged<CFArray>?).self)
  private static let active = symbol("SLSGetActiveSpace", as: (@convention(c) (Int32) -> UInt64).self)
  private static let move = symbol(
    "SLSMoveWindowsToManagedSpace", as: (@convention(c) (Int32, CFArray, UInt64) -> Void).self)

  /// How the window server has a window now.
  struct Seen {
    var (frame, drawn) = (CGRect.zero, CGRect.zero)
    var alpha: Float = 0
    var isIn = false
    /// While macOS minimizes a window or takes it to full screen, it is on a Space of kind 3 too, or on none.
    var isTaken = false

    var isVisible: Bool { isIn && alpha > 0.02 }
    /// macOS bends a window that it minimizes away from its middle. One that opens or closes only grows or shrinks a little.
    var isThere: Bool {
      isIn && !isTaken && alpha > 0.4 && Watch.isNear(frame, drawn, 8)
        && abs(frame.midY - drawn.midY) < 0.3 && abs(frame.midX - drawn.midX) < 0.3
    }
    /// Also while its Space slides in or away.
    var isWhole: Bool { isIn && !isTaken && alpha == 1 && frame.size == drawn.size }
  }
  static func seen(_ window: CGWindowID) -> Seen { seen([window])[0] }
  /// All in the same moment, and with one question: many would keep the window server busy, and the overlay waiting for it.
  static func seen(_ windows: [CGWindowID]) -> [Seen] {
    let found = answer(query(connection, windows as CFArray, Int32(windows.count)).takeRetainedValue()).takeRetainedValue()
    var all: [CGWindowID: Seen] = [:]
    while next(found) {
      let kinds = kindsOfSpaces(found)
      all[number(found)] = Seen(
        frame: bounds(found), drawn: screenRect(found), alpha: alpha(found), isIn: attributes(found) & 2 != 0,
        isTaken: kinds == 0 || kinds & 1 << 3 != 0)
    }
    return windows.map { all[$0] ?? Seen() }
  }

  /// On which any of them is.
  static func spaces(of windows: CGWindowID...) -> Set<UInt64> { spaces(of: windows) }
  static func spaces(of windows: [CGWindowID]) -> Set<UInt64> {
    Set(spaces(connection, 0xff, windows as CFArray)?.takeRetainedValue() as? [UInt64] ?? [])
  }
  /// The Space the user is in, and all there are.
  static var here: UInt64 { active(connection) }
  static var everywhere: Set<UInt64> {
    let displays = displays(connection)?.takeRetainedValue() as? [[String: Any]] ?? []
    return Set(displays.flatMap { ($0["Spaces"] as? [[String: Any]] ?? []).compactMap { $0["id64"] as? UInt64 } })
  }
  /// All that are on the screen, from the front to the back.
  static var order: [CGWindowID] {
    (CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []).compactMap { $0[kCGWindowNumber as String] as? CGWindowID }
  }
  /// The windows of a program that are on the screen, from the front to the back.
  static func order(of program: pid_t) -> [(id: CGWindowID, size: CGSize)] {
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
    return all.filter { $0[kCGWindowOwnerPID as String] as? pid_t == program }.map {
      ($0[kCGWindowNumber as String] as! CGWindowID, CGRect(dictionaryRepresentation: $0[kCGWindowBounds as String] as! NSDictionary)!.size)
    }
  }
  static func move(_ windows: [CGWindowID], to space: UInt64) { move(connection, windows as CFArray, space) }
}

/// The longest that something went on, from the first look at which it was so to the last. A look that the window server kept
/// waiting says nothing of the time before it.
struct Longest {
  private(set) var most = 0.0
  private var since: Double?

  mutating func see(_ isSo: Bool) {
    let now = CACurrentMediaTime()
    since = isSo ? since ?? now : nil
    most = max(most, now - (since ?? now))
  }
}

/// Looks as fast as it can, in two ways: at how the window server has each window now, and at its list of all windows, which
/// is a little older, but of one moment, and has their order.
final class Watch {
  struct Worst {
    /// Something of the overlay is seen, and its window is not there, or not on the same Space.
    var alone = Longest()
    var aloneInList = Longest()
    /// The window is there as it should be, and its border is not on it, or not in its place.
    var bare = Longest()
    var under = Longest()
    /// Since it left the place where the border still is.
    var behind = 0.0
    var looks = 0
    /// Between two of them.
    var gap = 0.0
  }
  private var worst = Worst()
  private var isOver = false
  private let lock = NSLock()

  static func isNear(_ one: CGRect, _ other: CGRect, _ most: Double) -> Bool {
    abs(one.minX - other.minX) <= most && abs(one.maxX - other.maxX) <= most
      && abs(one.minY - other.minY) <= most && abs(one.maxY - other.maxY) <= most
  }

  private static func distance(_ one: CGRect, _ other: CGRect) -> Double {
    abs(one.minX - other.minX) + abs(one.minY - other.minY) + abs(one.maxX - other.maxX) + abs(one.maxY - other.maxY)
  }

  /// `panels`: the border, and whatever else there is on the window.
  init(_ window: CGWindowID, _ panels: [CGWindowID]) {
    /// Where the window has been, and when it left.
    var path: [(frame: CGRect, left: Double)] = []
    thread { [self] in
      let all = Desk.seen([window] + panels)
      let (its, ours) = (all[0], all.dropFirst())
      let border = all[1]
      let isSeen = ours.contains(where: \.isVisible)
      // On a Space that slides, both are drawn away from their places, and together.
      let areTogether = its.isWhole && its.drawn == border.drawn
      let spaces = Desk.spaces(of: window)
      let areElsewhere = !its.isTaken && isSeen && Desk.spaces(of: [window] + panels) != spaces
        && zip(panels, ours).contains { $1.isVisible && Desk.spaces(of: $0) != spaces }
        && spaces == Desk.spaces(of: window)
      return { worst in
        worst.alone.see(isSeen && !its.isThere && !areTogether || areElsewhere)
        // A Space slides sideways. Mission Control moves a window that is alone down, and leaves it its size.
        worst.bare.see(its.isWhole && its.drawn.minY == its.frame.minY && !border.isVisible)
        guard its.isWhole, border.isVisible else { return }
        let now = CACurrentMediaTime()
        if let last = path.last, last.frame != its.frame { path[path.count - 1].left = now }
        if path.last?.frame != its.frame { path.append((its.frame, .infinity)) }
        // The border may be where the window was between two looks: the nearest place it was seen in will do.
        let at = path.min { Self.distance($0.frame, border.frame) < Self.distance($1.frame, border.frame) }!.left
        if at < now { worst.behind = max(worst.behind, now - at) }
      }
    }
    thread { [self] in
      let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
      let id = { (info: [String: Any]) in info[kCGWindowNumber as String] as? CGWindowID }
      let at = all.firstIndex { id($0) == window }
      let isOurs = { (info: [String: Any]) in
        panels.contains(id(info) ?? 0) && info[kCGWindowAlpha as String] as? Double ?? 1 > 0.02
      }
      let first = all.lastIndex(where: isOurs)
      return { worst in
        worst.aloneInList.see(at == nil && first != nil)
        worst.under.see(at != nil && first != nil && first! > at!)
      }
    }
  }

  private func thread(_ look: @escaping () -> (inout Worst) -> Void) {
    let thread = Thread { [self] in
      var last = CACurrentMediaTime()
      while !lock.withLock({ isOver }) {
        autoreleasepool {
          let note = look()
          let now = CACurrentMediaTime()
          lock.withLock {
            note(&worst)
            worst.looks += 1
            worst.gap = max(worst.gap, now - last)
          }
          last = now
        }
        // Without a rest the questions alone would keep the window server busy, and the overlay waiting for it.
        usleep(2000)
      }
    }
    thread.qualityOfService = .userInteractive
    thread.start()
  }

  func end() -> Worst {
    lock.withLock {
      isOver = true
      return worst
    }
  }
}

/// Films what these programs draw as the display shows it: nothing of the user's is ever in it. While macOS takes a Space away, only
/// this shows what is seen: it draws the windows as they were, and says that they are gone.
final class Film: NSObject, SCStreamOutput {
  /// Where the window rests, from the top left of the screen, and the part of the screen that is filmed.
  private static let frame = CGRect(
    x: Subject.frame.minX, y: CGDisplayBounds(CGMainDisplayID()).height - Subject.frame.maxY,
    width: Subject.frame.width, height: Subject.frame.height)
  private static let area = CGRect(
    x: 0, y: frame.minY - 50, width: CGDisplayBounds(CGMainDisplayID()).width, height: frame.height + 100)
  /// How far from the window the border may be: as far as that moves while the border comes after it.
  private let reach: Int
  private var stream: SCStream?
  private let queue = DispatchQueue(label: "film")
  private var alone: (since: Double, image: CGImage)?
  private(set) var worst: (seconds: Double, image: CGImage)?
  private(set) var count = 0
  /// The last frame, and whether the window was in it.
  private var last: CVPixelBuffer?
  private(set) var hasWindow = false
  /// Whether any frame had the border. A film that cannot see it would find it never alone.
  private(set) var hasSeenBorder = false
  var end: CGImage? { last.flatMap(Self.image) }
  /// One with the window and without the border, for somebody to look at.
  private(set) var between: CGImage?
  /// How many of those there are after the first with the border.
  private(set) var bare = 0
  /// Another window over an edge of this one, from the top left of the screen, and in how many frames in a row, at most, the
  /// border was seen on it.
  static let cover = CGRect(x: frame.minX - 80, y: frame.minY + 60, width: 300, height: frame.height - 120)
  private(set) var (over, isCovered) = (0, false)
  private var overNow = 0

  /// Made while all of it is on the screen: a program that has nothing there cannot be asked for.
  private static var filters: [[pid_t]: SCContentFilter] = [:]
  private static func filter(of programs: [pid_t]) async throws -> SCContentFilter {
    if let filter = filters[programs] { return filter }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
    let display = content.displays.first { $0.displayID == CGMainDisplayID() }!
    let ours = content.applications.filter { programs.contains($0.processID) }
    let filter = SCContentFilter(display: display, including: ours, exceptingWindows: [])
    filters[programs] = filter
    return filter
  }

  init(of programs: [pid_t], reach: Int) async throws {
    self.reach = reach
    super.init()
    let how = SCStreamConfiguration()
    how.sourceRect = Self.area
    (how.width, how.height) = (Int(Self.area.width), Int(Self.area.height))
    how.minimumFrameInterval = CMTime(value: 1, timescale: 120)
    how.pixelFormat = kCVPixelFormatType_32BGRA
    how.colorSpaceName = CGColorSpace.sRGB
    how.showsCursor = false
    how.queueDepth = 8
    let stream = SCStream(filter: try await Self.filter(of: programs), configuration: how, delegate: nil)
    try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
    try await stream.startCapture()
    self.stream = stream
  }

  func stop() async {
    let end = CACurrentMediaTime()
    try? await stream?.stopCapture()
    // While nothing changes there are no more frames: a border that is still alone has been so until now.
    queue.sync { noteAlone(until: end) }
  }
  private func noteAlone(until now: Double) {
    if let (since, image) = alone, now - since > worst?.seconds ?? 0 { worst = (now - since, image) }
    alone = nil
  }

  func stream(_ stream: SCStream, didOutputSampleBuffer buffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard let pixels = buffer.imageBuffer,
      let facts = (CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
      let time = facts[.displayTime] as? UInt64
    else { return }
    var base = mach_timebase_info()
    mach_timebase_info(&base)
    let now = Double(time) * Double(base.numer) / Double(base.denom) / 1e9
    count += 1
    last = pixels
    CVPixelBufferLockBaseAddress(pixels, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
    let bytes = CVPixelBufferGetBaseAddress(pixels)!.assumingMemoryBound(to: UInt8.self)
    let (row, width) = (CVPixelBufferGetBytesPerRow(pixels), CVPixelBufferGetWidth(pixels))
    let color = { (x: Int, y: Int) -> (red: Int, green: Int, blue: Int) in
      let at = bytes + y * row + min(max(x, 0), width - 1) * 4
      return (Int(at[2]), Int(at[1]), Int(at[0]))
    }
    // Vixi's red, and not that of the other document.
    let isBorder = { (x: Int, y: Int) in
      let at = color(x, y)
      return at.red > 150 && at.green > 30 && at.red - at.green > 90 && at.red - at.blue > 90
    }
    // White, or grey under a sheet, with the glow of the border on it or without.
    let isWindow = { (x: Int, y: Int) in
      let at = color(x, y)
      return at.red > 120 && at.green > 80 && at.blue > 80
    }
    // Below the title and above the bar. Wherever the border is, the window has to be next to it on one side.
    var (hasBorder, isAlone, isOver) = (false, false, false)
    let its = color(Int(Self.frame.minX) + 100, Int(Self.cover.midY - Self.area.minY))
    let hasCover = its.blue > 150 && its.red < 100
    if hasCover { isCovered = true }
    for part in [0.2, 0.35, 0.5, 0.65, 0.8] {
      let y = Int(Self.frame.minY - Self.area.minY + part * Self.frame.height)
      var x = 0
      while x < width {
        guard isBorder(x, y) else {
          x += 1
          continue
        }
        let start = x
        while x < width, isBorder(x, y) { x += 1 }
        // Not a line, but the window's red button.
        guard x - start < 8 else { continue }
        hasBorder = true
        if hasCover, Self.cover.contains(CGPoint(x: Double(start), y: Double(y) + Self.area.minY)) { isOver = true }
        if !(1...reach).contains(where: { isWindow(start - $0, y) || isWindow(x - 1 + $0, y) }) { isAlone = true }
      }
    }
    hasWindow = isWindow(Int(Self.frame.midX), Int(Self.frame.midY - Self.area.minY))
    if hasBorder { hasSeenBorder = true } else if hasWindow, hasSeenBorder { bare += 1 }
    if hasWindow, !hasBorder, between == nil { between = Self.image(pixels) }
    overNow = isOver ? overNow + 1 : 0
    over = max(over, overNow)
    if isAlone { alone = alone ?? Self.image(pixels).map { (now, $0) } } else { noteAlone(until: now) }
  }

  private static func image(_ pixels: CVPixelBuffer) -> CGImage? {
    let image = CIImage(cvPixelBuffer: pixels)
    return CIContext().createCGImage(image, from: image.extent)
  }
}
