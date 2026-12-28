// Keys as window-routed events, for windows whose app does not say what is in them, as with Blender and many games: the
// driver has nothing there to check its typing against, and such apps read each key, and Shift itself, like a real keyboard's.
import AppKit
import Carbon.HIToolbox

struct KeyPress: Decodable {
  /// A name such as "return", or a character on the user's keyboard.
  let key: String
  let modifiers: [String]
}

struct Keys {
  /// Apps that read their input once per frame still see every key go down and up.
  private static let gap = 0.012
  private static let named: [String: Int] = [
    "return": kVK_Return, "enter": kVK_Return, "tab": kVK_Tab, "\n": kVK_Return, "\t": kVK_Tab,
    "space": kVK_Space, "escape": kVK_Escape, "esc": kVK_Escape, "delete": kVK_Delete,
    "backspace": kVK_Delete, "forwarddelete": kVK_ForwardDelete, "home": kVK_Home, "end": kVK_End,
    "pageup": kVK_PageUp, "pagedown": kVK_PageDown, "up": kVK_UpArrow, "down": kVK_DownArrow,
    "left": kVK_LeftArrow, "right": kVK_RightArrow, "arrowup": kVK_UpArrow,
    "arrowdown": kVK_DownArrow, "arrowleft": kVK_LeftArrow, "arrowright": kVK_RightArrow,
    "f1": kVK_F1, "f2": kVK_F2, "f3": kVK_F3,
    "f4": kVK_F4, "f5": kVK_F5, "f6": kVK_F6, "f7": kVK_F7, "f8": kVK_F8, "f9": kVK_F9,
    "f10": kVK_F10, "f11": kVK_F11, "f12": kVK_F12,
  ]

  private let target: Target
  /// Throws when no key may be sent now.
  private let check: () throws -> Void

  /// `mouse` is where the agent's was last: such apps send keys to what is there. `stopped` is asked before every key.
  static func press(
    _ keys: [KeyPress], window: UInt32, expectedPid: pid_t? = nil, mouse: CGPoint?,
    stopped: @escaping () -> Bool
  ) throws {
    let target = try Target.find(window, expectedPid: expectedPid)
    try target.activate(mouse: mouse)
    let keyboard = Keys(target: try target.ofKeyboard()) {
      if stopped() { throw PenError(code: "stopped", message: "stopped") }
      if KeyWindow.isBlockedByUser(pid: target.pid, window: target.window) {
        throw PenError(
          code: "user_active",
          message: "another window of this app is in front. Wait until the user switches apps")
      }
    }
    for key in keys { try keyboard.press(key) }
    // Whoever asks what has the keyboard next must not get the answer from before.
    keyboard.target.waitForApp()
  }

  private init(target: Target, check: @escaping () throws -> Void) {
    self.target = target
    self.check = check
  }

  private func press(_ press: KeyPress) throws {
    try check()
    let named = Self.named[press.key.lowercased().replacingOccurrences(of: "_", with: "")]
    let typed = named == nil ? Self.layout[press.key] : nil
    // A character that is on no key goes without one.
    let isText = named == nil && typed == nil
    guard !isText || press.key.count == 1 && press.modifiers.isEmpty else {
      throw PenError(code: "invalid", message: "there is no key \"\(press.key)\"")
    }
    let code = named ?? typed?.code ?? 0
    let needed = typed.map { ($0.shift ? ["shift"] : []) + ($0.option ? ["alt"] : []) } ?? []
    let heldLower = Set(press.modifiers.map { $0.lowercased() })
    let has = { (mod: String) in
      mod == "alt"
        ? heldLower.contains("alt") || heldLower.contains("option") || heldLower.contains("opt")
        : heldLower.contains(mod)
    }
    let modifiers = press.modifiers + needed.filter { !has($0) }
    try target.holding(modifiers) { flags in
      if flags.contains(.maskCommand) {
        letSettle()
        // Meanwhile the user may have gone to another window of the app, and the shortcut would be for that one.
        try check()
      }
      for down in [true, false] {
        send(code, down: down, flags, isText ? press.key : nil)
        Thread.sleep(forTimeInterval: Self.gap)
      }
    }
  }

  /// Holds cmd for a moment, as a hand does. Text that is set, and not typed, belongs to a change of the document that ends with
  /// the app's next event. AppKit then looks whether it may save by itself, for some milliseconds, and hears the answer on the
  /// main thread. With cmd+w or cmd+s in the meantime the main thread waits for the answer, for ever.
  private func letSettle() {
    target.waitForApp()
    Thread.sleep(forTimeInterval: 0.03)
    target.waitForApp()
  }

  private func send(_ code: Int, down: Bool, _ flags: CGEventFlags, _ text: String?) {
    guard
      let event = CGEvent(
        keyboardEventSource: Target.source, virtualKey: CGKeyCode(code), keyDown: down)
    else { return }
    event.flags = flags
    if let text {
      let units = Array(text.utf16)
      event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    }
    target.post(event)
  }

  /// Which key gives which character on the keyboard the user has chosen, plain before shifted.
  private static let layout = DispatchQueue.main.sync(execute: currentLayout)

  /// macOS answers this on the main thread only.
  private static func currentLayout() -> [String: (code: Int, shift: Bool, option: Bool)] {
    guard
      let input = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(),
      let pointer = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData)
    else { return [:] }
    let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
    var keys: [String: (code: Int, shift: Bool, option: Bool)] = [:]
    data.withUnsafeBytes { bytes in
      guard let table = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return }
      for (shift, option) in [(false, false), (true, false), (false, true), (true, true)] {
        let state = UInt32(((shift ? shiftKey : 0) | (option ? optionKey : 0)) >> 8)
        // Up to the last key of the main block: the number pad gives the same characters.
        for code in 0..<kVK_ANSI_KeypadDecimal {
          var (dead, length): (UInt32, Int) = (0, 0)
          var units = [UniChar](repeating: 0, count: 4)
          UCKeyTranslate(
            table, UInt16(code), UInt16(kUCKeyActionDown), state, UInt32(LMGetKbdType()),
            OptionBits(kUCKeyTranslateNoDeadKeysBit), &dead, units.count, &length, &units)
          let text = String(utf16CodeUnits: units, count: length)
          guard length > 0, text.unicodeScalars.allSatisfy({ $0.value >= 32 }) else { continue }
          if keys[text] == nil { keys[text] = (code, shift, option) }
        }
      }
    }
    return keys
  }
}
