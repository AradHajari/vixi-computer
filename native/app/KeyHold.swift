// What the user types while an agent has the front for a moment would end up in the agent's window. So it is held back, and
// goes to the user's own window as soon as that is in front again. It is in memory only, and nothing looks at it.
import AppKit
import Carbon.HIToolbox

@MainActor final class KeyHold {
  /// An agent has the front for less than this. Whatever goes wrong, the keyboard works again after it.
  private static let limit = 5.0
  /// Of a pause while a password field has the keyboard: macOS gives those keys to nobody else, so none could be held back.
  private static let longPause = 30.0
  /// What an event that it sends itself carries: a key that was held back, or the end of them.
  private static let (handedOver, last): (Int64, Int64) = (0x5669_7869, 0x5669_7870)

  /// How long the user has done nothing, as far as the front may be taken from them.
  static nonisolated var pause: Double {
    let idle = CGEventSource.secondsSinceLastEventType(
      .combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
    return IsSecureEventInputEnabled() && idle < longPause ? 0 : idle
  }

  private var tap: CFMachPort?
  private var held: [CGEvent] = []
  private var isOver = false
  /// All of it has arrived. Keys still go through the tap, but none is held back any more.
  private var isThrough = false
  private var passedAt = Date.distantPast

  init() {
    let keys: [CGEventType] = [.keyDown, .keyUp, .flagsChanged]
    tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
      eventsOfInterest: keys.reduce(0) { $0 | 1 << $1.rawValue },
      callback: { _, type, event, hold in
        // On the main run loop, which it was added to.
        let passes = MainActor.assumeIsolated {
          Unmanaged<KeyHold>.fromOpaque(hold!).takeUnretainedValue().passes(event, type)
        }
        return passes ? Unmanaged.passUnretained(event) : nil
      }, userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let tap else { return }
    CFRunLoopAddSource(CFRunLoopGetMain(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    after(Self.limit) { self.end() }
  }

  /// Hands over what was held back, and what is typed until that has arrived.
  func end() {
    guard tap != nil, !isOver else { return }
    isOver = true
    handOver()
    after(1) { [self] in
      guard !isThrough else { return }
      for event in held { event.post(tap: .cgSessionEventTap) }
      held = []
      close()
    }
  }

  /// In a gap between two keys, as one on its way through the tap could be lost with it, or be overtaken by the next.
  private func close() {
    isThrough = true
    after(0.05) { [self] in
      guard let tap else { return }
      if -passedAt.timeIntervalSinceNow < 0.05 { return close() }
      CGEvent.tapEnable(tap: tap, enable: false)
      self.tap = nil
      after(0.5) { CFMachPortInvalidate(tap) }
    }
  }

  private func after(_ seconds: Double, _ work: @escaping @MainActor () -> Void) {
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { MainActor.assumeIsolated(work) }
  }

  /// Sends it through the tap once more, with an event behind it that says when all of it is through. Until then other keys are
  /// still held back, so that none can overtake these.
  private func handOver() {
    let send = { (event: CGEvent, mark: Int64) in
      event.setIntegerValueField(.eventSourceUserData, value: mark)
      event.post(tap: .cgSessionEventTap)
    }
    for event in held { send(event, Self.handedOver) }
    held = []
    guard let end = CGEvent(source: nil) else { return }
    end.type = .flagsChanged
    end.flags = CGEventSource.flagsState(.combinedSessionState)
    send(end, Self.last)
  }

  private func passes(_ event: CGEvent, _ type: CGEventType) -> Bool {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      tap.map { CGEvent.tapEnable(tap: $0, enable: true) }
      return true
    }
    let mark = event.getIntegerValueField(.eventSourceUserData)
    if mark == Self.last {
      if held.isEmpty { close() } else { handOver() }
      return false
    }
    passedAt = Date()
    if isThrough || mark == Self.handedOver { return true }
    // The driver's own keys are for the window in front.
    let sender = pid_t(event.getIntegerValueField(.eventSourceUnixProcessID))
    guard sender != driver.processIdentifier, let copy = event.copy() else { return true }
    held.append(copy)
    return false
  }
}
