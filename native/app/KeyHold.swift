// What the user types while an agent has the front for a moment would end up in the agent's window. So it is held back, and
// goes to the user's own window as soon as that is in front again. It is in memory only, and nothing looks at it.
import AppKit
import Carbon.HIToolbox

@MainActor final class KeyHold {
  /// An agent has the front for less than this. Whatever goes wrong, the keyboard works again after it.
  private static let limit = 5.0
  /// Of a pause while a password field has the keyboard: macOS gives those keys to nobody else, so none could be held back.
  private static let longPause = 30.0
  private static weak var latest: KeyHold?

  /// How long the user has done nothing, as far as the front may be taken from them. Keys that wait for them say that they are
  /// back, also when an agent's own input came after those.
  static var pause: Double {
    if latest?.held.isEmpty == false { return 0 }
    let idle = CGEventSource.secondsSinceLastEventType(
      .combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
    return IsSecureEventInputEnabled() && idle < longPause ? 0 : idle
  }

  private var tap: KeyTap?
  private var held: [CGEvent] = []
  /// None is held back any more, though all of them still go through the tap.
  private var isThrough = false
  private var whenDone: (() -> Void)?
  /// What an event that it sends itself carries: a key that was held back, or the end of them. Its own, as the next hold may
  /// begin before the last one is gone.
  private let handedOver = Int64.random(in: 1...Int64.max)
  private let last = -Int64.random(in: 1...Int64.max)

  init?() {
    guard !IsSecureEventInputEnabled() else { return nil }
    guard let tap = KeyTap(.cgSessionEventTap, passes: { [weak self] in self?.passes($0) ?? true })
    else {
      return nil
    }
    self.tap = tap
    Self.latest = self
    after(Self.limit) { [weak self] in
      guard let self, !self.isThrough else { return }
      // Never replay buffered user keys globally while the agent's window may still be in front:
      // discard buffered events and reopen the tap so subsequent typing reaches whatever is focused.
      self.held = []
      self.isThrough = true
      self.tap?.close()
    }
  }

  /// Hands over what was held back, and what is typed until that has arrived. If the user's window is not back to take it,
  /// nobody gets it.
  func end(isBack: Bool, then done: @escaping () -> Void) {
    whenDone = done
    if !isBack || isThrough {
      held = []
      return finish()
    }
    if held.isEmpty { return finish() }
    handOver()
    // The end may get lost, for one when a password field has taken the keyboard since: discard any remaining events
    // rather than posting them globally without a verified destination.
    after(1) { self.finish() }
  }

  private func finish() {
    guard let whenDone else { return }
    self.whenDone = nil
    held = []
    isThrough = true
    tap?.close()
    whenDone()
  }

  /// Sends it through the tap once more, with an event behind it that says when all of it is through. Until then other keys are
  /// still held back, so that none can overtake these.
  private func handOver() {
    let send = { (event: CGEvent, mark: Int64) in
      event.setIntegerValueField(.eventSourceUserData, value: mark)
      event.post(tap: .cgSessionEventTap)
    }
    for event in held { send(event, handedOver) }
    held = []
    guard let end = CGEvent(source: nil) else { return }
    end.type = .flagsChanged
    end.flags = CGEventSource.flagsState(.combinedSessionState)
    send(end, last)
  }

  private func passes(_ event: CGEvent) -> Bool {
    let mark = event.getIntegerValueField(.eventSourceUserData)
    if mark == last {
      if held.isEmpty { finish() } else { handOver() }
      return false
    }
    if isThrough || mark == handedOver { return true }
    // The driver's own keys are for the window in front. A keyboard has no process.
    let sender = pid_t(event.getIntegerValueField(.eventSourceUnixProcessID))
    let isDrivers = sender != 0 && sender == driver.processIdentifier
    guard !isDrivers, let copy = event.copy() else { return true }
    held.append(copy)
    return false
  }
}
