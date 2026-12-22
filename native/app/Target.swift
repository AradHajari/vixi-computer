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
    dlsym(handle, name).map { unsafeBitCast($0, to: type) }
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

  /// Tells an app that it is active with `window` key, without raising it or taking the user's keyboard focus.
  static func activate(window: UInt32, _ active: Bool) {
    guard let postRecord, let mainConnection, let windowOwner, let connectionProcess else { return }
    var owner: Int32 = 0
    var process = [UInt8](repeating: 0, count: 8)
    guard windowOwner(mainConnection(), window, &owner) == 0,
      process.withUnsafeMutableBytes({ connectionProcess(owner, $0.baseAddress!) }) == 0
    else { return }
    var record = [UInt8](repeating: 0, count: 0xF8)
    record[0x04] = 0xF8
    record[0x08] = 0x0D
    withUnsafeBytes(of: window.littleEndian) { record.replaceSubrange(0x3C..<0x40, with: $0) }
    record[0x8A] = active ? 1 : 2
    _ = process.withUnsafeBytes { postRecord($0.baseAddress!, record) }
  }
}

struct Target {
  let window: UInt32
  let pid: pid_t
  let frame: CGRect
  /// Which presses belong together.
  let gesture = Int64(DispatchTime.now().uptimeNanoseconds & 0x3FFF_FFFF)

  /// The window as it is now.
  static func find(_ window: UInt32) throws -> Target {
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
    else { throw PenError(code: "not_found", message: "the window is gone") }
    return Target(window: window, pid: pid, frame: frame)
  }

  /// Does something while the app takes the window for the key one.
  func whileActive(_ work: (Target) throws -> Void) throws {
    SkyLight.activate(window: window, true)
    defer {
      // Not if the user is in the app by now: they may have taken over in the middle of it.
      if NSWorkspace.shared.frontmostApplication?.processIdentifier != pid {
        SkyLight.activate(window: window, false)
      }
    }
    Thread.sleep(forTimeInterval: 0.05)
    try work(self)
  }

  func post(_ event: CGEvent) { SkyLight.post?(pid, event) }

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
    let outside = CGPoint(x: -1, y: -1)
    let screen = point.map { CGPoint(x: frame.minX + $0.x, y: frame.minY + $0.y) }
    guard
      let event = CGEvent(
        mouseEventSource: Self.source, mouseType: type, mouseCursorPosition: screen ?? outside,
        mouseButton: button)
    else { return }
    for (field, value) in [
      (0, phase), (1, clicks), (3, Int64(button.rawValue)), (7, touch ? 3 : 0), (40, Int64(pid)),
      (51, Int64(window)), (91, Int64(window)), (92, Int64(window)), (58, gesture),
    ] {
      CGEventField(rawValue: UInt32(field)).map { event.setIntegerValueField($0, value: value) }
    }
    event.flags = flags
    SkyLight.setWindowLocation?(event, (Self.localStamp ? point : screen) ?? outside)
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
