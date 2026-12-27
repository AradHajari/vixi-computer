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
      let rect = CGRect(dictionaryRepresentation: box), rect.width > 1, rect.height > 1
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
  var isMinimized = false

  /// One that opens bounces a little around its middle. One that macOS begins to minimize leaves it with the first frame.
  var isInPlace: Bool {
    drawn == frame
      || abs(drawn.midX - frame.midX) < 0.25 && abs(drawn.midY - frame.midY) < 0.25
        && abs(drawn.width - frame.width) <= 2 + frame.width / 100
  }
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
    var second = connection
    _ = symbol("SLSNewConnection", as: (@convention(c) (Int32, UnsafeMutablePointer<Int32>) -> Int32).self)?(0, &second)
    return second
  }()
  private static let spacesOf = symbol(
    "SLSCopySpacesForWindows", as: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)
  private static let kind = symbol("SLSSpaceGetType", as: (@convention(c) (Int32, UInt64) -> Int32).self)
  private static let displayOf = symbol(
    "SLSCopyManagedDisplayForWindow", as: (@convention(c) (Int32, UInt32) -> Unmanaged<CFString>?).self)
  private static let current = symbol(
    "SLSManagedDisplayGetCurrentSpace", as: (@convention(c) (Int32, CFString) -> UInt64).self)
  private static let move = symbol(
    "SLSMoveWindowsToManagedSpace", as: (@convention(c) (Int32, CFArray, UInt64) -> Void).self)
  private static let begin = symbol("SLSTransactionCreate", as: (@convention(c) (Int32) -> Unmanaged<CFTypeRef>?).self)
  private static let order = symbol(
    "SLSTransactionOrderWindow", as: (@convention(c) (CFTypeRef, UInt32, Int32, UInt32) -> Int32).self)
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

  /// Whether it can say all that a panel needs to stay with its window wherever that goes.
  static let isKnown =
    query != nil && answer != nil && next != nil && number != nil && bounds != nil && screenRect != nil && alpha != nil
    && attributes != nil && tags != nil && kindsOfSpaces != nil && spacesOf != nil && move != nil

  // MARK: Asking

  static func glance(_ window: UInt32) -> Glance? { glances([window])[window] }

  /// All of it with one question. The window server lets each wait, the longest just when it begins to move a window, and
  /// between two answers everything may be different.
  static func glances(_ windows: [UInt32]) -> [UInt32: Glance] { glances(windows, on: connection) }

  /// The main thread does not wait, where macOS allows that, and is told.
  static func glances(_ windows: [UInt32], _ tell: @escaping ([UInt32: Glance]) -> Void) {
    guard isKnown, second != connection else { return tell(glances(windows)) }
    questions.async {
      let now = glances(windows, on: second)
      DispatchQueue.main.async { tell(now) }
    }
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
    guard let result = query!(connection, windows as CFArray, Int32(windows.count))?.takeRetainedValue(),
      let window = answer!(result)?.takeRetainedValue()
    else { return all }
    while next!(window) {
      let kinds = kindsOfSpaces!(window)
      all[number!(window)] = Glance(
        frame: WindowInfo.flip(bounds!(window)), drawn: WindowInfo.flip(screenRect!(window)), alpha: alpha!(window),
        isIn: attributes!(window) & 2 != 0, isTaken: kinds == 0 || kinds & 1 << 3 != 0,
        isMinimized: tags!(window) & 1 << 60 != 0)
    }
    return all
  }

  /// Not just out of sight: its app may be hidden, or the window minimized, and the agent goes on working in it.
  static func isClosed(_ window: UInt32) -> Bool {
    guard let info = WindowInfo(window) else { return true }
    let now = glance(window)
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [Any]
    let isOutOfSight = now?.isMinimized == true || NSRunningApplication(processIdentifier: info.pid)?.isHidden == true
    return now?.isIn != true && list?.isEmpty != false && !isOutOfSight
  }

  /// None while macOS takes the window somewhere. This knows it some milliseconds before a glance does.
  static func spaces(of window: UInt32) -> Set<UInt64> {
    let all = Int32(0xff)
    let spaces = spacesOf?(connection, all, [window] as CFArray)?.takeRetainedValue() as? [UInt64] ?? []
    return spaces.contains { kind?(connection, $0) == 3 } ? [] : Set(spaces)
  }

  /// Whether the user is on the Space of a window that is on these.
  static func isHere(_ window: UInt32, on spaces: Set<UInt64>) -> Bool {
    guard let displayOf, let current, let display = displayOf(connection, window)?.takeRetainedValue() else { return true }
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
    guard isKnown, let space = spaces.first, self.spaces(of: number) != spaces else { return }
    move!(connection, [number] as CFArray, space)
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

  // MARK: Being told

  /// What may be different: a window's frame, its place among the others too, or something around it. Or it has left a Space.
  enum Change { case frame, order, surroundings, left }

  private static var onChange: (UInt32?, Change) -> Void = { _, _ in }

  /// `onChange` is told at once, and of which window, if it is about one.
  static func listen(_ onChange: @escaping (UInt32?, Change) -> Void) {
    self.onChange = onChange
    // Closed, moved, resized, reordered, on another level, shown, hidden.
    for event: UInt32 in [804, 806, 807, 808, 811, 815, 816] {
      hear(event) { event, data, _, _, _ in WindowServer.tell(data, 0, event == 806 || event == 807 ? .frame : .order) }
    }
    // Came to a Space or left it: the Space, and then the window.
    for event: UInt32 in [1325, 1326] {
      hear(event) { event, data, _, _, _ in WindowServer.tell(data, 8, event == 1326 ? .left : .surroundings) }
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
