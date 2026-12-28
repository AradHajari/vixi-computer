// What the window server knows of a window, and what it says by itself when one changes. There is no public way to most of
// this. Where macOS lacks a part, the overlay has only its own looks to go by, and follows on the user's Space alone.
import AppKit

/// What the public list of windows says about one. It may be some milliseconds old. Reading it needs no permission.
struct WindowInfo {
  let id: UInt32
  let frame: NSRect
  /// Where anybody can see it. macOS says so of a transparent window too, and a border around that would be on the one behind.
  let onScreen: Bool
  let layer: Int
  let pid: Int32

  /// Nil only when there is no such window any more.
  init?(_ id: UInt32) {
    var ids = [UnsafeRawPointer(bitPattern: UInt(id))]
    guard
      let info = (CGWindowListCreateDescriptionFromArray(CFArrayCreate(nil, &ids, 1, nil)) as? [[String: Any]])?.first
    else { return nil }
    self.init(info)
  }

  init?(_ info: [String: Any]) {
    guard let id = info[kCGWindowNumber as String] as? UInt32,
      let box = info[kCGWindowBounds as String] as? NSDictionary,
      let rect = CGRect(dictionaryRepresentation: box)
    else { return nil }
    self.id = id
    frame = Self.flip(rect)
    onScreen =
      info[kCGWindowIsOnscreen as String] as? Bool == true
      && info[kCGWindowAlpha as String] as? Double ?? 1 > 0.05
    layer = info[kCGWindowLayer as String] as? Int ?? 0
    pid = info[kCGWindowOwnerPID as String] as? Int32 ?? 0
  }

  /// Quartz measures down from the top of the primary display, AppKit up from its bottom.
  static func flip(_ rect: CGRect) -> NSRect {
    let top = CGDisplayBounds(CGMainDisplayID()).height
    return NSRect(x: rect.minX, y: top - rect.maxY, width: rect.width, height: rect.height)
  }
}

/// What can change from one frame to the next, as it is at this moment.
struct Glance: Equatable {
  let frame: NSRect
  /// Where macOS draws it. While it minimizes, opens or closes a window, and in Mission Control, that is somewhere else.
  let drawn: NSRect
  let alpha: Float
  let isIn: Bool
  /// macOS minimizes it, brings it back, or takes it to full screen or out of it. It is on a Space made only for this, or on
  /// its way there and on none, and macOS begins to bend it long before `drawn` says so.
  var isTaken = false

  /// One that opens bounces a little around its middle. One that macOS begins to minimize leaves it with the first frame.
  var isInPlace: Bool {
    drawn == frame
      || abs(drawn.midX - frame.midX) < 0.25 && abs(drawn.midY - frame.midY) < 0.25
        && abs(drawn.width - frame.width) <= 2 + frame.width / 100
  }
}

/// A window's own level and app, and what lies over it, from the back to the front, on the Space where it is.
struct Order {
  struct Window {
    let id: UInt32
    let frame: NSRect
    let layer: Int
    /// There is nothing to see of it. Some of the system's are only a point high or wide.
    var isTiny: Bool { frame.width <= 1 || frame.height <= 1 }
  }
  var window: Window?
  var above: [Window] = []
  /// Of these, the window's own sheets and popovers are.
  var attached: Set<UInt32> = []
  /// Every window there on the same level.
  var all: [UInt32] = []
  /// Within that level, of the window and what is attached to it. macOS gives them higher ones on a Space in full screen.
  var subLevels: [UInt32: Int32] = [:]
}

/// All that says where the panels of a window belong, and whether they are there.
struct Look {
  let glances: [UInt32: Glance]
  /// The rest is missing when the window is not in.
  var spaces: [UInt32: Set<UInt64>] = [:]
  var isHere = false
  var order: Order?
}

enum WindowServer {
  /// Read something of the window that an answer has got to.
  private typealias ReadNumber = @convention(c) (CFTypeRef) -> UInt64
  private typealias ReadFrame = @convention(c) (CFTypeRef) -> CGRect
  private typealias Heard = @convention(c) (UInt32, UnsafeRawPointer?, Int, UnsafeMutableRawPointer?, Int32) -> Void

  private static let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
  private static func symbol<T>(_ name: String, as type: T.Type) -> T? {
    skyLight.flatMap { dlsym($0, name) }.map { unsafeBitCast($0, to: type) }
  }

  private static let connection = symbol("SLSMainConnectionID", as: (@convention(c) () -> Int32).self)?() ?? 0
  /// For questions from another thread. AppKit has the first one: a question on it while AppKit moves a panel makes the window
  /// server wait for half a second. The same one where macOS gives no other.
  private static let second = {
    var second: Int32 = 0
    _ = symbol("SLSNewConnection", as: (@convention(c) (Int32, UnsafeMutablePointer<Int32>) -> Int32).self)?(0, &second)
    return second == 0 ? connection : second
  }()
  private static let spacesOf = symbol(
    "SLSCopySpacesForWindows", as: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)
  private static let kind = symbol("SLSSpaceGetType", as: (@convention(c) (Int32, UInt64) -> Int32).self)
  /// A window with its sheets and popovers.
  private static let associated = symbol(
    "SLSCopyAssociatedWindows", as: (@convention(c) (Int32, UInt32) -> Unmanaged<CFArray>?).self)
  private static let displayOf = symbol(
    "SLSCopyManagedDisplayForWindow", as: (@convention(c) (Int32, UInt32) -> Unmanaged<CFString>?).self)
  private static let current = symbol(
    "SLSManagedDisplayGetCurrentSpace", as: (@convention(c) (Int32, CFString) -> UInt64).self)
  private static let move = symbol(
    "SLSMoveWindowsToManagedSpace", as: (@convention(c) (Int32, CFArray, UInt64) -> Void).self)
  private static let add = symbol(
    "SLSAddWindowsToSpaces", as: (@convention(c) (Int32, CFArray, CFArray) -> Void).self)
  private static let begin = symbol("SLSTransactionCreate", as: (@convention(c) (Int32) -> Unmanaged<CFTypeRef>?).self)
  private static let order = symbol(
    "SLSTransactionOrderWindow", as: (@convention(c) (CFTypeRef, UInt32, Int32, UInt32) -> Int32).self)
  /// Of the windows on one level, those with a higher one stay over all others, whatever is raised.
  private static let setSubLevel = symbol(
    "SLSTransactionSetWindowSubLevel", as: (@convention(c) (CFTypeRef, UInt32, Int32) -> Int32).self)
  private static let subLevel = symbol("SLSGetWindowSubLevel", as: (@convention(c) (Int32, UInt32) -> Int32).self)
  private static let setAlpha = symbol(
    "SLSTransactionSetWindowAlpha", as: (@convention(c) (CFTypeRef, UInt32, Float) -> Int32).self)
  private static let commit = symbol("SLSTransactionCommit", as: (@convention(c) (CFTypeRef, Int32) -> Int32).self)
  private static let register = symbol(
    "SLSRegisterConnectionNotifyProc",
    as: (@convention(c) (Int32, Heard, UInt32, UnsafeMutableRawPointer?) -> Int32).self)
  private static let request = symbol(
    "SLSRequestNotificationsForWindows", as: (@convention(c) (Int32, UnsafePointer<UInt32>, Int32) -> Int32).self)
  private static let query = symbol(
    "SLSWindowQueryWindows", as: (@convention(c) (Int32, CFArray, Int32) -> Unmanaged<CFTypeRef>?).self)
  private static let answer = symbol(
    "SLSWindowQueryResultCopyWindows", as: (@convention(c) (CFTypeRef) -> Unmanaged<CFTypeRef>?).self)
  private static let next = symbol("SLSWindowIteratorAdvance", as: (@convention(c) (CFTypeRef) -> Bool).self)
  private static let number = symbol("SLSWindowIteratorGetWindowID", as: (@convention(c) (CFTypeRef) -> UInt32).self)
  private static let bounds = symbol("SLSWindowIteratorGetBounds", as: ReadFrame.self)
  private static let screenRect = symbol("SLSWindowIteratorGetScreenRect", as: ReadFrame.self)
  private static let alpha = symbol("SLSWindowIteratorGetAlpha", as: (@convention(c) (CFTypeRef) -> Float).self)
  private static let attributes = symbol("SLSWindowIteratorGetAttributes", as: ReadNumber.self)
  private static let tags = symbol("SLSWindowIteratorGetTags", as: ReadNumber.self)
  private static let kindsOfSpaces = symbol("SLSWindowIteratorGetSpaceTypeMask", as: ReadNumber.self)
  private static let level = symbol("SLSWindowIteratorGetLevel", as: (@convention(c) (CFTypeRef) -> Int32).self)
  private static let countAll = symbol(
    "SLSGetOnScreenWindowCount", as: (@convention(c) (Int32, Int32, UnsafeMutablePointer<Int32>) -> Int32).self)
  private static let listAll = symbol(
    "SLSGetOnScreenWindowList",
    as: (@convention(c) (Int32, Int32, Int32, UnsafeMutablePointer<UInt32>, UnsafeMutablePointer<Int32>) -> Int32).self)

  /// Those of a Space that the user is not in, in their order too.
  private static let listOf = symbol(
    "SLSCopyWindowsWithOptionsAndTags",
    as: (@convention(c) (
      Int32, UInt32, CFArray, UInt32, UnsafeMutablePointer<UInt64>, UnsafeMutablePointer<UInt64>
    ) -> Unmanaged<CFArray>?).self)

  /// Whether it can say all that a panel needs to stay with its window wherever that goes.
  static let isKnown =
    query != nil && answer != nil && next != nil && number != nil && bounds != nil && screenRect != nil && alpha != nil
    && attributes != nil && kindsOfSpaces != nil && level != nil && countAll != nil
    && listAll != nil && spacesOf != nil && move != nil

  // MARK: Asking

  static func glance(_ window: UInt32) -> Glance? { glances([window])[window] }

  /// All of it with one question. The window server lets each wait, the longest just when it begins to move a window, and
  /// between two answers everything may be different.
  static func glances(_ windows: [UInt32]) -> [UInt32: Glance] { glances(windows, on: connection) }

  static func look(at window: UInt32, _ panels: [UInt32], withOrder: Bool) -> Look {
    look(at: window, panels, withOrder: withOrder, on: connection)
  }

  /// The main thread does not wait, where macOS allows that, and is told. `withOrder` is not for a window that moves: asked
  /// from another thread, that question has kept AppKit from moving a panel for half a second.
  static func look(at window: UInt32, _ panels: [UInt32], withOrder: Bool, _ tell: @escaping (Look) -> Void) {
    guard isKnown, second != connection else { return tell(look(at: window, panels, withOrder: withOrder)) }
    questions.async {
      let now = look(at: window, panels, withOrder: withOrder, on: second)
      DispatchQueue.main.async { tell(now) }
    }
  }
  private static func look(at window: UInt32, _ panels: [UInt32], withOrder: Bool, on connection: Int32) -> Look {
    var look = Look(glances: glances([window] + panels, on: connection))
    // Nothing else counts when the border has to go, and it has to go now.
    guard let now = look.glances[window], now.isIn, !now.isTaken else { return look }
    for one in [window] + panels { look.spaces[one] = spaces(of: one, on: connection) }
    look.isHere = isHere(window, on: look.spaces[window]!, connection)
    if withOrder { look.order = order(of: window, isHere: look.isHere, on: connection) }
    return look
  }

  static func order(of window: UInt32, isHere: Bool) -> Order { order(of: window, isHere: isHere, on: connection) }
  /// Of one on the user's Space. The main thread does not wait.
  static func order(of window: UInt32, _ tell: @escaping (Order) -> Void) {
    guard isKnown, second != connection else { return tell(order(of: window, isHere: true)) }
    questions.async {
      let order = order(of: window, isHere: true, on: second)
      DispatchQueue.main.async { tell(order) }
    }
  }

  /// The public list is only of the Space that the user is in. Read on another thread, it keeps AppKit waiting more often, and
  /// it takes longer.
  private static func order(of window: UInt32, isHere: Bool, on connection: Int32) -> Order {
    guard isKnown else {
      let list = isHere ? CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow], window) as? [[String: Any]] ?? [] : []
      let described = { (info: WindowInfo) in Order.Window(id: info.id, frame: info.frame, layer: info.layer) }
      let above = list.reversed().compactMap(WindowInfo.init).map(described).filter { !$0.isTiny }
      return Order(window: WindowInfo(window).map(described), above: above)
    }
    var all: [UInt32] = []
    if isHere {
      var count: Int32 = 0
      _ = countAll!(connection, 0, &count)
      // Another one may open between the two questions.
      all = [UInt32](repeating: 0, count: Int(count) + 16)
      _ = listAll!(connection, 0, Int32(all.count), &all, &count)
      all = Array(all.prefix(Int(count)))
    } else if let space = spaces(of: window, on: connection).first {
      let (onlyShown, none) = (UInt32(2), UInt32(0))
      var (with, without) = (UInt64(0), UInt64(0))
      all = listOf?(connection, none, [space] as CFArray, onlyShown, &with, &without)?.takeRetainedValue() as? [UInt32] ?? []
    }
    let above = all.firstIndex(of: window).map { Array(all[..<$0]) } ?? []
    var found: [UInt32: Order.Window] = [:]
    each(of: all.isEmpty ? [window] : all, on: connection) {
      let id = number!($0)
      found[id] = Order.Window(id: id, frame: WindowInfo.flip(bounds!($0)), layer: Int(level!($0)))
    }
    let seen = above.reversed().compactMap { found[$0] }.filter { !$0.isTiny }
    let group = Set(associated?(connection, window)?.takeRetainedValue() as? [UInt32] ?? [])
    let level = found[window]?.layer
    let subLevels = group.union([window]).map { ($0, subLevel?(connection, $0) ?? 0) }
    return Order(
      window: found[window], above: seen, attached: group, all: all.filter { found[$0]?.layer == level },
      subLevels: Dictionary(uniqueKeysWithValues: subLevels))
  }
  private static let questions = DispatchQueue(label: "questions", qos: .userInteractive, attributes: .concurrent)

  private static func glances(_ windows: [UInt32], on connection: Int32) -> [UInt32: Glance] {
    var all: [UInt32: Glance] = [:]
    guard isKnown else {
      for info in windows.compactMap(WindowInfo.init) {
        all[info.id] = Glance(frame: info.frame, drawn: info.frame, alpha: 1, isIn: info.onScreen)
      }
      return all
    }
    each(of: windows, on: connection) {
      let kinds = kindsOfSpaces!($0)
      all[number!($0)] = Glance(
        frame: WindowInfo.flip(bounds!($0)), drawn: WindowInfo.flip(screenRect!($0)), alpha: alpha!($0),
        isIn: attributes!($0) & 2 != 0, isTaken: kinds == 0 || kinds & 1 << 3 != 0)
    }
    return all
  }

  /// All in the same moment.
  private static func each(of windows: [UInt32], on connection: Int32, _ read: (CFTypeRef) -> Void) {
    guard let query, let answer, let next,
      let result = query(connection, windows as CFArray, Int32(windows.count))?.takeRetainedValue(),
      let window = answer(result)?.takeRetainedValue()
    else { return }
    while next(window) { read(window) }
  }

  /// Not just out of sight: its app may be hidden, or the window minimized, and the agent goes on working in it.
  static func isClosed(_ window: UInt32) -> Bool {
    guard let info = WindowInfo(window) else { return true }
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [Any]
    if glance(window)?.isIn == true || list?.isEmpty == false { return false }
    // Where macOS does not say whether it is minimized, it may be.
    return isMinimized(window) == false && NSRunningApplication(processIdentifier: info.pid)?.isHidden != true
  }
  private static func isMinimized(_ window: UInt32) -> Bool? {
    var isMinimized: Bool?
    each(of: [window], on: connection) { found in isMinimized = tags.map { $0(found) & 1 << 60 != 0 } }
    return isMinimized
  }

  /// None while macOS takes the window somewhere. This knows it some milliseconds before a glance does.
  static func spaces(of window: UInt32) -> Set<UInt64> { spaces(of: window, on: connection) }
  private static func spaces(of window: UInt32, on connection: Int32) -> Set<UInt64> {
    let all = Int32(0xff)
    let spaces = spacesOf?(connection, all, [window] as CFArray)?.takeRetainedValue() as? [UInt64] ?? []
    return spaces.contains { kind?(connection, $0) == 3 } ? [] : Set(spaces)
  }

  /// Whether the user is on the Space of a window that is on these.
  private static func isHere(_ window: UInt32, on spaces: Set<UInt64>, _ connection: Int32) -> Bool {
    guard isKnown, let displayOf, let current, let display = displayOf(connection, window)?.takeRetainedValue() else { return true }
    return spaces.contains(current(connection, display))
  }

  // MARK: Panels

  /// Whether the panel is in, on these Spaces and no others.
  static func holds(_ panel: NSPanel, on spaces: Set<UInt64>) -> Bool {
    guard isKnown else { return panel.isVisible }
    let number = UInt32(panel.windowNumber)
    return panel.isVisible && glance(number)?.isIn == true && self.spaces(of: number) == spaces
  }

  /// Takes a panel that is in to these Spaces. AppKit puts it on the one that the user is in.
  static func take(_ panel: NSPanel, to spaces: Set<UInt64>) {
    let number = UInt32(panel.windowNumber)
    let now = self.spaces(of: number)
    guard isKnown, let space = spaces.first, now != spaces else { return }
    if now.isEmpty || !now.isSubset(of: spaces) { move!(connection, [number] as CFArray, space) }
    if spaces.count > 1 { add?(connection, [number] as CFArray, Array(spaces) as CFArray) }
  }

  /// Takes panels off the screen with one message that needs no answer. AppKit waits for many, and the window server is at its
  /// busiest just when a window goes. Transparent too: on a Space that slides away it goes on drawing one that is only out.
  static func takeOut(_ panels: [NSPanel]) {
    guard let order, let setAlpha, let commit, let changes = begin?(connection)?.takeRetainedValue() else { return }
    for panel in panels {
      _ = setAlpha(changes, UInt32(panel.windowNumber), 0)
      _ = order(changes, UInt32(panel.windowNumber), 0, 0)
    }
    _ = commit(changes, 0)
  }

  /// Keeps panels that are in over all other windows like this one, or puts them right above it, all in one frame. False where
  /// macOS cannot.
  static func lift(_ panels: [NSPanel], _ isLifted: Bool, above window: UInt32, on level: Int32) -> Bool {
    guard isKnown, let setSubLevel, subLevel != nil, let order, let commit, let changes = begin?(connection)?.takeRetainedValue()
    else { return false }
    var below = window
    for number in panels.map({ UInt32($0.windowNumber) }) {
      _ = setSubLevel(changes, number, isLifted ? level + 1 : level)
      if !isLifted { _ = order(changes, number, 1, below) }
      below = number
    }
    _ = commit(changes, 0)
    return true
  }

  // MARK: Being told

  /// What may be different: a window's frame, its place among the others too, or something around it. Or it was closed or
  /// hidden, or has left a Space.
  /// What comes later here counts for what comes before it.
  enum Change: Comparable { case frame, surroundings, order, gone }

  private static var onChange: (UInt32?, Change) -> Void = { _, _ in }

  /// `onChange` is told at once, and of which window, if it is about one.
  static func listen(_ onChange: @escaping (UInt32?, Change) -> Void) {
    self.onChange = onChange
    // Closed, hidden.
    for event: UInt32 in [804, 816] { hear(event) { _, data, _, _, _ in WindowServer.tell(data, 0, .gone) } }
    // Moved, resized.
    for event: UInt32 in [806, 807] { hear(event) { _, data, _, _, _ in WindowServer.tell(data, 0, .frame) } }
    // Reordered, on another level, shown.
    for event: UInt32 in [808, 811, 815] { hear(event) { _, data, _, _, _ in WindowServer.tell(data, 0, .order) } }
    // Came to a Space or left it: the Space, and then the window.
    for event: UInt32 in [1325, 1326] {
      hear(event) { event, data, _, _, _ in WindowServer.tell(data, 8, event == 1326 ? .gone : .surroundings) }
    }
    // The user went to another Space.
    hear(1401) { _, _, _, _, _ in WindowServer.onChange(nil, .surroundings) }
  }
  private static func hear(_ event: UInt32, _ heard: Heard) { _ = register?(connection, heard, event, nil) }
  private static func tell(_ data: UnsafeRawPointer?, _ offset: Int, _ change: Change) {
    if let data { onChange(data.loadUnaligned(fromByteOffset: offset, as: UInt32.self), change) }
  }

  /// It speaks only of windows that it was asked about.
  static func watch(_ windows: [UInt32]) { _ = request?(connection, windows, Int32(windows.count)) }
}
