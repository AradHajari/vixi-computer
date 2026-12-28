// The window that events go to: posted to its process, never to the shared pointer or keyboard.
import AppKit
import Carbon.HIToolbox

struct PenError: Error {
  let code: String
  let message: String
}

/// The window server calls that have no public equivalent, resolved at run time.
enum SkyLight {
  private static let handle = dlopen(
    "/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)

  private static func symbol<T>(_ name: String, as type: T.Type) -> T? {
    guard let handle else { return nil }
    return dlsym(handle, name).map { unsafeBitCast($0, to: type) }
  }

  static let post = symbol(
    "SLEventPostToPid", as: (@convention(c) (pid_t, CGEvent) -> Void).self)
  static let setWindowLocation = symbol(
    "CGEventSetWindowLocation", as: (@convention(c) (CGEvent, CGPoint) -> Void).self)
  static let postRecord = symbol(
    "SLPSPostEventRecordTo",
    as: (@convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32).self)
  static let mainConnection = symbol(
    "SLSMainConnectionID", as: (@convention(c) () -> Int32).self)
  static let windowOwner = symbol(
    "SLSGetWindowOwner",
    as: (@convention(c) (Int32, UInt32, UnsafeMutablePointer<Int32>) -> Int32).self)
  static let connectionProcess = symbol(
    "SLSGetConnectionPSN", as: (@convention(c) (Int32, UnsafeMutableRawPointer) -> Int32).self)
  private static let connectionPID = symbol(
    "SLSConnectionGetPID", as: (@convention(c) (Int32, UnsafeMutablePointer<pid_t>) -> Int32).self)
  private static let setFront = symbol(
    "_SLPSSetFrontProcessWithOptions",
    as: (@convention(c) (UnsafeRawPointer, UInt32, UInt32) -> Int32).self)

  private static let front = symbol(
    "SLPSGetFrontProcess", as: (@convention(c) (UnsafeMutableRawPointer) -> Int32).self)
  private static let keyFocus = symbol(
    "SLPSGetKeyFocusProcess",
    as: (@convention(c) (UnsafeMutableRawPointer, UnsafeMutableRawPointer) -> Int32).self)
  private static let stealKeyFocus = symbol(
    "SLPSStealKeyFocus", as: (@convention(c) (UnsafeMutableRawPointer, UInt32) -> Int32).self)
  private static let releaseKeyFocus = symbol(
    "SLPSReleaseKeyFocus", as: (@convention(c) (UnsafeMutableRawPointer, UInt32) -> Int32).self)
  private static let connectionOfProcess = symbol(
    "SLSGetConnectionIDForPSN",
    as: (@convention(c) (Int32, UnsafeRawPointer, UnsafeMutablePointer<Int32>) -> Int32).self)
  private static let spacesOfWindows = symbol(
    "SLSCopySpacesForWindows",
    as: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)

  private static let associated = symbol(
    "SLSCopyAssociatedWindows", as: (@convention(c) (Int32, UInt32) -> Unmanaged<CFArray>?).self)

  private static func connection(of window: UInt32) -> Int32? {
    var owner: Int32 = 0
    guard let mainConnection, let windowOwner, windowOwner(mainConnection(), window, &owner) == 0
    else { return nil }
    return owner
  }

  /// How the window server knows the process that a window belongs to.
  private static func process(of window: UInt32) -> [UInt8]? {
    guard let connectionProcess, let owner = connection(of: window) else { return nil }
    var process = [UInt8](repeating: 0, count: 8)
    guard process.withUnsafeMutableBytes({ connectionProcess(owner, $0.baseAddress!) }) == 0
    else { return nil }
    return process
  }

  /// The process that draws a window. The list of windows leaves out those that are part of another process's window.
  static func pid(of window: CGWindowID) -> pid_t? {
    var pid: pid_t = 0
    guard let connectionPID, let owner = connection(of: window), connectionPID(owner, &pid) == 0,
      pid > 0
    else { return nil }
    return pid
  }

  private static let isOrderedIn = symbol(
    "SLSWindowIsOrderedIn",
    as: (@convention(c) (Int32, CGWindowID, UnsafeMutablePointer<UInt8>) -> Int32).self)

  /// Whether a window is open somewhere, also on a Space the user is not in. Apps keep sheets they have closed.
  static func isOpen(_ window: CGWindowID) -> Bool {
    var isIn: UInt8 = 0
    guard let mainConnection, let isOrderedIn else { return false }
    return isOrderedIn(mainConnection(), window, &isIn) == 0 && isIn != 0
  }

  private static let query = symbol(
    "SLSWindowQueryWindows", as: (@convention(c) (Int32, CFArray, Int32) -> Unmanaged<CFTypeRef>?).self)
  private static let found = symbol(
    "SLSWindowQueryResultCopyWindows", as: (@convention(c) (CFTypeRef) -> Unmanaged<CFTypeRef>?).self)
  private static let advance = symbol("SLSWindowIteratorAdvance", as: (@convention(c) (CFTypeRef) -> Bool).self)
  private static let tags = symbol("SLSWindowIteratorGetTags", as: (@convention(c) (CFTypeRef) -> UInt64).self)
  private typealias ReadFrame = @convention(c) (CFTypeRef) -> CGRect
  private static let bounds = symbol("SLSWindowIteratorGetBounds", as: ReadFrame.self)
  private static let screenRect = symbol("SLSWindowIteratorGetScreenRect", as: ReadFrame.self)

  /// Reads something of a window, all of it at the same moment.
  private static func read<T>(_ window: CGWindowID, _ read: (CFTypeRef) -> T) -> T? {
    guard let mainConnection, let query, let found, let advance,
      let result = query(mainConnection(), [window] as CFArray, 1)?.takeRetainedValue(),
      let windows = found(result)?.takeRetainedValue(), advance(windows)
    else { return nil }
    return read(windows)
  }

  /// What macOS says about a window, wherever it is. Nil only when there is none.
  static func info(of window: CGWindowID) -> [String: Any]? {
    var ids = [UnsafeRawPointer(bitPattern: UInt(window))]
    return (CGWindowListCreateDescriptionFromArray(CFArrayCreate(nil, &ids, 1, nil)) as? [[String: Any]])?.first
  }

  /// Open, or only minimized or hidden with its app, where macOS goes on drawing it. Otherwise the app may just have kept it.
  static func isKept(_ window: CGWindowID, pid: pid_t) -> Bool {
    if isOpen(window) || NSRunningApplication(processIdentifier: pid)?.isHidden == true { return true }
    let minimized: UInt64 = 0x1000_0000_0000_0000
    return tags.flatMap { tags in read(window) { tags($0) & minimized != 0 } } ?? false
  }

  /// Whether macOS draws a window beside its place, as it does while its Space slides in or away. One that is only moved is
  /// drawn where it is, and so is one of which macOS says anything else.
  static func isBesideItsPlace(_ window: CGWindowID) -> Bool {
    guard let bounds, let screenRect, let (its, drawn) = read(window, { (bounds($0), screenRect($0)) }) else { return false }
    return !its.isEmpty && its.size == drawn.size && (abs(its.minX - drawn.minX) > 1 || abs(its.minY - drawn.minY) > 1)
  }

  /// The windows that belong to one: its sheets, popovers and toolbars.
  static func attached(to window: CGWindowID) -> Set<CGWindowID> {
    guard let mainConnection, let all = associated?(mainConnection(), window)?.takeRetainedValue() else { return [] }
    return Set(all as? [CGWindowID] ?? []).subtracting([window])
  }

  struct WindowDesc {
    let id: CGWindowID
    let pid: pid_t
    let layer: Int
    let title: String
    let alpha: Double
    let onScreen: Bool
    let frame: CGRect
    let spaces: Set<UInt64>
  }

  /// Pure helper: returns the owning main content window when `win` is an untitled macOS fullscreen toolbar strip
  /// (e.g. NSToolbarFullScreenWindow or Chrome's stacked tab/omnibox/container strips).
  static func fullscreenToolbarOwner(of win: WindowDesc, in peers: [WindowDesc]) -> WindowDesc? {
    guard win.layer == 0, win.title.isEmpty, win.frame.height > 0, win.frame.height <= 220 else {
      return nil
    }
    let candidates = peers.filter { peer in
      guard peer.id != win.id,
        peer.pid == win.pid,
        peer.layer == 0,
        peer.alpha > 0.05,
        !peer.title.isEmpty
      else { return false }
      if win.onScreen && !peer.onScreen { return false }
      if !win.spaces.isEmpty, !peer.spaces.isEmpty, win.spaces.isDisjoint(with: peer.spaces) {
        return false
      }
      return abs(peer.frame.minX - win.frame.minX) <= 2
        && abs(peer.frame.width - win.frame.width) <= 2
        && peer.frame.width >= 600
        && peer.frame.height >= max(240, win.frame.height * 2)
        && win.frame.minY <= peer.frame.minY + 40
        && win.frame.maxY >= peer.frame.minY - 220
    }
    return candidates.min { abs($0.frame.minY - win.frame.maxY) < abs($1.frame.minY - win.frame.maxY) }
  }

  /// Pure helper: picks the top real content window from a PID's on-screen windows (front-to-back order).
  static func pickTopWindow(from own: [WindowDesc], preferred: CGWindowID? = nil) -> CGWindowID? {
    let layer0 = own.filter { $0.layer == 0 }
    let real = layer0.filter {
      $0.alpha > 0.05
        && $0.frame.width > 2
        && $0.frame.height > 2
        && fullscreenToolbarOwner(of: $0, in: layer0) == nil
    }
    if let preferred, real.contains(where: { $0.id == preferred }) {
      return preferred
    }
    if let first = real.first {
      return first.id
    }
    if let nonToolbar = layer0.first(where: { fullscreenToolbarOwner(of: $0, in: layer0) == nil }) {
      return nonToolbar.id
    }
    return own.first?.id
  }

  private static func spaceSet(of id: CGWindowID) -> Set<UInt64> {
    guard let mainConnection, let spacesOfWindows,
      let list = spacesOfWindows(mainConnection(), 7, [id] as CFArray)?.takeRetainedValue()
        as? [UInt64]
    else { return [] }
    return Set(list)
  }

  private static func describe(_ list: [[String: Any]], includeSpaces: Bool = false) -> [WindowDesc] {
    list.compactMap {
      guard let id = $0[kCGWindowNumber as String] as? CGWindowID,
        let pid = $0[kCGWindowOwnerPID as String] as? pid_t,
        let box = $0[kCGWindowBounds as String] as? NSDictionary,
        let frame = CGRect(dictionaryRepresentation: box)
      else { return nil }
      let layer = $0[kCGWindowLayer as String] as? Int ?? 0
      let title = ($0[kCGWindowName as String] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      let alpha = $0[kCGWindowAlpha as String] as? Double ?? 1.0
      let onScreen = $0[kCGWindowIsOnscreen as String] as? Bool ?? false
      let spaces = includeSpaces ? spaceSet(of: id) : []
      return WindowDesc(
        id: id, pid: pid, layer: layer, title: title, alpha: alpha, onScreen: onScreen,
        frame: frame, spaces: spaces)
    }
  }

  /// Normalizes a fullscreen toolbar strip window ID to its owning main content window ID on the same Space.
  static func resolveContentWindow(_ window: CGWindowID, pid: pid_t) -> CGWindowID {
    let all = CGWindowListCopyWindowInfo([.optionAll], 0) as? [[String: Any]] ?? []
    let pidLayer0 = all.filter {
      $0[kCGWindowOwnerPID as String] as? pid_t == pid && ($0[kCGWindowLayer as String] as? Int ?? 0) == 0
    }
    let own = describe(pidLayer0, includeSpaces: true)
    guard let target = own.first(where: { $0.id == window }),
      let owner = fullscreenToolbarOwner(of: target, in: own)
    else { return window }
    return owner.id
  }

  /// The window that `pid` reports as its focused AX window (normalized off any fullscreen toolbar strip).
  static func focusedWindow(of pid: pid_t) -> CGWindowID? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    guard let id = app.element(kAXFocusedWindowAttribute)?.windowNumber, owner(of: id) == pid else {
      return nil
    }
    return resolveContentWindow(id, pid: pid)
  }

  /// The one on top, among those on screen (pure CoreGraphics, safe on the main thread). Skips untitled
  /// macOS fullscreen toolbar strips (e.g. NSToolbarFullScreenWindow and Chrome's tab/omnibox strips)
  /// and tiny invisible helpers so keyboard restoration always targets the real window.
  static func topWindow(of pid: pid_t) -> CGWindowID? {
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
    let own = describe(all).filter { $0.pid == pid }
    guard !own.isEmpty else { return nil }
    return pickTopWindow(from: own)
  }

  static func showsMenu(of pid: pid_t) -> Bool {
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
    return all.contains {
      $0[kCGWindowOwnerPID as String] as? pid_t == pid
        && $0[kCGWindowLayer as String] as? Int == Int(CGWindowLevelForKey(.popUpMenuWindow))
    }
  }

  static func owner(of window: CGWindowID) -> pid_t? {
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]]
    return info?.first?[kCGWindowOwnerPID as String] as? pid_t
  }

  /// On the screen.
  static func frame(of window: CGWindowID) -> CGRect? {
    let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]]
    let box = info?.first?[kCGWindowBounds as String] as? NSDictionary
    return box.flatMap(CGRect.init(dictionaryRepresentation:))
  }

  /// Whether a point (in window-local points) is clear of covering windows above `window`.
  /// Ignores only Vixi's own overlay (`ignorePid`). When `anyAbove` is false (before activation), ordinary layer-0 windows
  /// of other apps are allowed because activation raises `window` above them; when `anyAbove` is true (after raising),
  /// ANY visible window above `window` at `point` fails closed. Returns false on any missing metadata or ambiguity.
  static func coverAt(
    pid: pid_t, window: CGWindowID, at point: CGPoint, ignorePid: pid_t?, anyAbove: Bool = false
  ) -> Bool {
    guard
      let all = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], 0) as? [[String: Any]],
      let idx = all.firstIndex(where: { $0[kCGWindowNumber as String] as? CGWindowID == window })
    else { return false }
    let target = all[idx]
    guard
      target[kCGWindowOwnerPID as String] as? pid_t == pid,
      let targetLayer = target[kCGWindowLayer as String] as? Int,
      let box = target[kCGWindowBounds as String] as? NSDictionary,
      let targetFrame = CGRect(dictionaryRepresentation: box)
    else { return false }
    let screenPoint = CGPoint(x: targetFrame.origin.x + point.x, y: targetFrame.origin.y + point.y)
    guard targetFrame.contains(screenPoint) else { return false }
    for above in all[..<idx] {
      guard let otherPid = above[kCGWindowOwnerPID as String] as? pid_t else { return false }
      if let ignorePid, otherPid == ignorePid { continue }
      let alpha = above[kCGWindowAlpha as String] as? Double ?? 1.0
      if alpha <= 0 { continue }
      guard
        let otherBox = above[kCGWindowBounds as String] as? NSDictionary,
        let otherFrame = CGRect(dictionaryRepresentation: otherBox),
        let otherLayer = above[kCGWindowLayer as String] as? Int
      else { return false }
      guard otherFrame.contains(screenPoint) else { continue }
      if anyAbove || otherLayer > targetLayer || otherPid == pid { return false }
    }
    return true
  }

  /// Puts a window and its app in front, and none of the app's other windows.
  static func bringForward(window: CGWindowID) {
    let asTheUser: UInt32 = 0x200
    _ = process(of: window)?.withUnsafeBytes { setFront?($0.baseAddress!, window, asTheUser) }
  }

  /// The process that has taken the user's keys from the app in front, if one has: an app does so for each menu it opens.
  static var keyTaker: pid_t? {
    guard let front, let keyFocus, let mainConnection, let connectionOfProcess, let connectionPID
    else { return nil }
    var (first, taker) = ([UInt8](repeating: 0, count: 8), [UInt8](repeating: 0, count: 8))
    var (more, connection, pid): (UInt64, Int32, pid_t) = (0, 0, 0)
    guard keyFocus(&taker, &more) == 0, front(&first) == 0, taker != first,
      connectionOfProcess(mainConnection(), taker, &connection) == 0,
      connectionPID(connection, &pid) == 0, pid > 0
    else { return nil }
    return pid
  }

  /// Gives the user's keys back to the app in front, which closes the menu that had them.
  static func takeKeysBack() {
    var process: UInt64 = 0
    guard let stealKeyFocus, let releaseKeyFocus, stealKeyFocus(&process, 0) == 0 else { return }
    _ = releaseKeyFocus(&process, 0)
  }

  /// Tells an app that it is active with `window` key, or that it no longer is, without raising it or taking the user's
  /// keyboard.
  static func activate(window: CGWindowID, _ active: Bool) {
    send(0x0D, to: window) { $0[0x8A] = active ? 1 : 2 }
  }

  /// Makes a window the key one of its app, if the app takes itself for active. It is a click that is nowhere.
  static func makeKey(window: CGWindowID) {
    for type: UInt8 in [0x01, 0x02] {
      send(type, to: window) {
        $0[0x3A] = 0x10
        $0.replaceSubrange(0x20..<0x30, with: repeatElement(0xFF, count: 0x10))
      }
    }
  }

  /// Makes another window the key one of an app that takes itself for active. A click that is nowhere does so only after the
  /// word that a click is to make the app active, which changes nothing else.
  static func moveKeys(to window: CGWindowID) {
    send(0x0D, to: window) { $0[0x8A] = 9 }
    makeKey(window: window)
  }

  private static func send(_ type: UInt8, to window: CGWindowID, _ fill: (inout [UInt8]) -> Void) {
    guard let postRecord, let process = process(of: window) else { return }
    var record = [UInt8](repeating: 0, count: 0xF8)
    record[0x04] = 0xF8
    record[0x08] = type
    withUnsafeBytes(of: window.littleEndian) { record.replaceSubrange(0x3C..<0x40, with: $0) }
    fill(&record)
    _ = process.withUnsafeBytes { postRecord($0.baseAddress!, record) }
  }
}

struct Target {
  let window: UInt32
  let pid: pid_t
  let frame: CGRect
  /// Which presses belong together.
  let gesture = Int64(DispatchTime.now().uptimeNanoseconds & 0x3FFF_FFFF)

  /// The window as it is now. When `expectedPid` is provided, rejects reused window IDs owned by another process.
  static func find(_ window: UInt32, expectedPid: pid_t? = nil) throws -> Target {
    guard AXIsProcessTrusted() else {
      throw PenError(code: "not_trusted", message: "Vixi Computer Use needs Accessibility")
    }
    guard SkyLight.post != nil, SkyLight.setWindowLocation != nil else {
      throw PenError(code: "unsupported", message: "this macOS version has no background input")
    }
    guard
      let info =
        (CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]])?.first,
      let pid = info[kCGWindowOwnerPID as String] as? pid_t,
      let box = info[kCGWindowBounds as String] as? NSDictionary,
      let frame = CGRect(dictionaryRepresentation: box)
    else {
      // The app would take keys and clicks for one of its windows that are on the screen.
      guard SkyLight.info(of: window) == nil else {
        throw PenError(code: "failed", message: "the window is minimized: name the element, or bring the window to the front")
      }
      throw PenError(code: "not_found", message: "the window is gone")
    }
    if let expectedPid, pid != expectedPid {
      throw PenError(code: "not_found", message: "window owner changed")
    }
    return Target(window: window, pid: pid, frame: frame)
  }

  /// The app takes the window for the key one from now on, until no agent works in it any more. Apps such as Blender then look
  /// where the real mouse is, so `mouse` tells them again where the agent's was.
  func activate(mouse: CGPoint? = nil) throws {
    let isNew = try KeyWindow.moveForAgent(in: pid, to: window)
    if isNew, let mouse { self.mouse(.mouseMoved, at: mouse, phase: 2, clicks: 0) }
  }

  /// Where the app's keys go. What is in a file dialog belongs to another process, and the app does not pass its keys on.
  /// Which process that is cannot be told of a question on top of such a dialog.
  func ofKeyboard() throws -> Target {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    guard let focused = app.element(kAXFocusedUIElementAttribute) else { return self }
    let elsewhere = PenError(code: "elsewhere", message: "the keyboard is in another process")
    if let number = focused.windowNumber, number > 0 {
      guard let owner = SkyLight.pid(of: number), owner != pid else { return self }
      guard let dialog = focused.fileDialog else { throw elsewhere }
      return Target(window: window, pid: dialog, frame: frame)
    }
    let role: String? = app.element(kAXFocusedWindowAttribute)?.value(kAXRoleAttribute)
    if role == kAXSheetRole { throw elsewhere }
    return self
  }

  func post(_ event: CGEvent) { SkyLight.post?(pid, event) }

  /// Keeps the next move of the mouse apart from the last one. macOS makes one out of all those an app has not got to yet, and a
  /// circle would become a polygon, unless something else is in between: a scroll by nothing, in no window.
  func endMove() {
    let scroll = CGEvent(
      scrollWheelEvent2Source: Self.source, units: .pixel, wheelCount: 1, wheel1: 0, wheel2: 0,
      wheel3: 0)
    guard let scroll else { return }
    scroll.flags = []
    scroll.location = Self.nowhere
    SkyLight.setWindowLocation?(scroll, Self.nowhere)
    post(scroll)
  }

  /// Returns once the app has caught up with what it was sent, or is too busy to say so.
  func waitForApp() {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    let _: Bool? = app.value(kAXFrontmostAttribute)
  }

  /// Holds keys such as "shift" while something else happens. Many apps go by the events these keys send themselves.
  func holding(_ names: [String], _ work: (CGEventFlags) throws -> Void) throws {
    let held = try names.map { name in
      guard let modifier = Self.modifiers[name.lowercased()] else {
        throw PenError(code: "invalid", message: "there is no key \"\(name)\"")
      }
      return modifier
    }
    var flags: CGEventFlags = []
    let send = { (code: Int, down: Bool) in
      let event = CGEvent(
        keyboardEventSource: Self.source, virtualKey: CGKeyCode(code), keyDown: down)
      guard let event else { return }
      event.type = .flagsChanged
      event.flags = flags
      post(event)
    }
    for (code, flag) in held {
      flags.insert(flag)
      send(code, true)
    }
    // Whatever happens, they come up again: the app would take every click after that for a shift-click.
    defer {
      for (code, flag) in held.reversed() {
        flags.remove(flag)
        send(code, false)
      }
    }
    try work(flags)
  }

  /// `at` is in the window's own points; nil is far outside it. macOS 27 reads the stamped window location as window-local,
  /// earlier versions as a point on the screen.
  func mouse(
    _ type: CGEventType, at point: CGPoint?, phase: Int64, clicks: Int64 = 1,
    button: CGMouseButton = .left,
    flags: CGEventFlags = [], touch: Bool = false
  ) {
    let screen = point.map { CGPoint(x: frame.minX + $0.x, y: frame.minY + $0.y) }
    guard
      let event = CGEvent(
        mouseEventSource: Self.source, mouseType: type, mouseCursorPosition: screen ?? Self.nowhere,
        mouseButton: button)
    else { return }
    for (field, value) in [
      (0, phase), (1, clicks), (3, Int64(button.rawValue)), (7, touch ? 3 : 0), (40, Int64(pid)),
      (51, Int64(window)), (91, Int64(window)), (92, Int64(window)), (58, gesture),
    ] {
      CGEventField(rawValue: UInt32(field)).map { event.setIntegerValueField($0, value: value) }
    }
    event.flags = flags
    SkyLight.setWindowLocation?(event, (Self.localStamp ? point : screen) ?? Self.nowhere)
    post(event)
  }

  /// Chromium takes no input as a user's until it has seen a press: one far outside the window. Other apps get none, as a
  /// paint app may take it for the start of a line.
  func prime(at point: CGPoint) {
    guard isChromium else { return }
    mouse(.mouseMoved, at: point, phase: 2, clicks: 0, touch: true)
    Thread.sleep(forTimeInterval: 0.015)
    mouse(.leftMouseDown, at: nil, phase: 1, touch: true)
    mouse(.leftMouseUp, at: nil, phase: 2, touch: true)
    Thread.sleep(forTimeInterval: 0.1)
  }

  /// Chrome, Electron and other apps built on Chromium carry its ICU data in their framework.
  private var isChromium: Bool {
    let files = FileManager.default
    guard
      let frameworks = NSRunningApplication(processIdentifier: pid)?.bundleURL?
        .appendingPathComponent("Contents/Frameworks"),
      let names = try? files.contentsOfDirectory(atPath: frameworks.path)
    else { return false }
    return names.contains {
      files.fileExists(atPath: frameworks.appendingPathComponent("\($0)/Resources/icudtl.dat").path)
    }
  }

  static let source = CGEventSource(stateID: .hidSystemState)
  /// Off every display, also of one to the left of or above the main one.
  private static let nowhere = CGPoint(x: -100_000, y: -100_000)
  private static let localStamp =
    ProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 27
  private static let modifiers: [String: (code: Int, flag: CGEventFlags)] = {
    let command = (kVK_Command, CGEventFlags.maskCommand)
    let control = (kVK_Control, CGEventFlags.maskControl)
    let option = (kVK_Option, CGEventFlags.maskAlternate)
    return [
      "cmd": command, "command": command, "meta": command, "super": command, "win": command,
      "ctrl": control, "control": control, "alt": option, "option": option, "opt": option,
      "shift": (kVK_Shift, .maskShift), "fn": (kVK_Function, .maskSecondaryFn),
    ]
  }()
}
