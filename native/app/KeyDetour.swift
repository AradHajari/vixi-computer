// An app has the user's keyboard for as long as it has a menu open, also behind the window they are in, and closes the menu
// if it loses that. So the menu that an agent opened keeps the keyboard, and each key on its way there goes to the user's own
// app instead. The exception is macOS's own shortcuts, such as the app switcher's: it takes none while a menu has the
// keyboard, so for those the menu has to go.
import AppKit
import Carbon.HIToolbox

@MainActor final class KeyDetour {
  /// How long the menu may take to go.
  private static let patience = 0.5

  private let process: pid_t
  private var tap: KeyTap?
  /// One of those shortcuts, and what was typed since.
  private var waiting: [CGEvent] = []
  private var isOver = false
  private var forwardedModifiersTo: pid_t?

  var owner: pid_t { process }
  var isDone: Bool { isOver }

  /// From the menu of a process. `user` is asked for every key: they may go to another app meanwhile.
  init(from process: pid_t, to user: @escaping () -> pid_t?) {
    self.process = process
    // Before macOS looks for its shortcuts. What the agent types goes to the menu's process, and does not come by here.
    tap = KeyTap(.cgSessionEventTap) { [weak self] event in
      guard let self, !isOver, let user = user(), let post = SkyLight.post else { return true }
      if waiting.isEmpty, event.type != .keyDown || !Self.shortcuts.contains(Self.shortcut(event)) {
        if event.type == .flagsChanged {
          forwardedModifiersTo = event.flags.isEmpty ? nil : user
        }
        post(user, event)
      } else if let copy = event.copy() {
        if waiting.isEmpty { closeMenu() }
        waiting.append(copy)
      }
      return false
    }
  }

  /// The menu is gone, or it is the user's to deal with.
  func end() {
    if waiting.isEmpty { finish() }
  }

  /// macOS goes back to its shortcuts once the menu is off the screen.
  private func closeMenu() {
    // Clear any modifier flags we forwarded directly to the user's app so they never stick after a system shortcut.
    if let user = forwardedModifiersTo, let clear = CGEvent(source: nil) {
      clear.type = .flagsChanged
      clear.flags = []
      SkyLight.post?(user, clear)
      forwardedModifiersTo = nil
    }
    SkyLight.takeKeysBack()
    let deadline = Date(timeIntervalSinceNow: Self.patience)
    func wait() {
      after(0.02) { [self] in
        if SkyLight.showsMenu(of: process), Date() < deadline { wait() } else { finish() }
      }
    }
    wait()
  }

  private func finish() {
    isOver = true
    waiting.forEach { $0.post(tap: .cghidEventTap) }
    waiting = []
    tap?.close()
  }

  /// The arrows and function keys always say that Fn is held, in an event as well as in macOS's list.
  private static let modifiers: [(CGEventFlags, Int)] = [
    (.maskCommand, cmdKey), (.maskShift, shiftKey), (.maskAlternate, optionKey), (.maskControl, controlKey),
    (.maskSecondaryFn, Int(kEventKeyModifierFnMask)),
  ]

  /// A key with what is held.
  private static func shortcut(_ event: CGEvent) -> [Int] {
    let held = modifiers.reduce(0) { event.flags.contains($1.0) ? $0 | $1.1 : $0 }
    return [Int(event.getIntegerValueField(.keyboardEventKeycode)), held]
  }

  /// Those with Command or Control. The others are single keys, which a menu may do without.
  private static var shortcuts: Set<[Int]> = []

  /// Looks which ones the user has set. That takes 10 ms or more, too long for the moment in which a menu opens.
  static func learnShortcuts() {
    var list: Unmanaged<CFArray>?
    guard CopySymbolicHotKeys(&list) == noErr, let all = list?.takeRetainedValue() as? [[String: Any]]
    else { return }
    shortcuts = Set(
      all.compactMap { one in
        guard one[kHISymbolicHotKeyEnabled as String] as? Bool == true,
          let code = one[kHISymbolicHotKeyCode as String] as? Int,
          let held = one[kHISymbolicHotKeyModifiers as String] as? Int, held & (cmdKey | controlKey) != 0
        else { return nil }
        return [code, held]
      })
  }
}
