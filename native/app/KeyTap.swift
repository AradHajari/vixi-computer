// A place where the user's keys come through, for as long as Vixi has to do something about them and no longer.
import AppKit

@MainActor final class KeyTap {
  private var port: CFMachPort?
  private var source: CFRunLoopSource?
  private var passedAt = 0.0
  private var closingDeadline: Double?
  /// Whether a key goes on its way.
  private let passes: (CGEvent) -> Bool

  init?(_ place: CGEventTapLocation, passes: @escaping (CGEvent) -> Bool) {
    self.passes = passes
    let keys: [CGEventType] = [.keyDown, .keyUp, .flagsChanged]
    port = CGEvent.tapCreate(
      tap: place, place: .headInsertEventTap, options: .defaultTap,
      eventsOfInterest: keys.reduce(0) { $0 | 1 << $1.rawValue },
      callback: { _, type, event, tap in
        // On the main run loop, which it was added to.
        let passes = MainActor.assumeIsolated {
          Unmanaged<KeyTap>.fromOpaque(tap!).takeUnretainedValue().came(event, type)
        }
        return passes ? Unmanaged.passUnretained(event) : nil
      }, userInfo: Unmanaged.passUnretained(self).toOpaque())
    guard let port else { return nil }
    let runLoopSource = CFMachPortCreateRunLoopSource(nil, port, 0)
    self.source = runLoopSource
    CFRunLoopAddSource(CFRunLoopGetMain(), runLoopSource, .commonModes)
  }

  deinit {
    if let port {
      CGEvent.tapEnable(tap: port, enable: false)
      if let source { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
      CFMachPortInvalidate(port)
    }
  }

  private func came(_ event: CGEvent, _ type: CGEventType) -> Bool {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      port.map { CGEvent.tapEnable(tap: $0, enable: true) }
      return true
    }
    passedAt = ProcessInfo.processInfo.systemUptime
    return passes(event)
  }

  /// In a gap between two keys, as one on its way through could be lost with it, or be overtaken by the next.
  func close() {
    let now = ProcessInfo.processInfo.systemUptime
    let deadline = closingDeadline ?? (now + 0.5)
    closingDeadline = deadline
    after(0.05) { [self] in
      guard let port else { return }
      let current = ProcessInfo.processInfo.systemUptime
      if current - passedAt < 0.05 && current < deadline { return close() }
      CGEvent.tapEnable(tap: port, enable: false)
      if let source {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        self.source = nil
      }
      self.port = nil
      // What is on its way to the callback still arrives, and finds this here.
      after(0.5) { withExtendedLifetime(self) { CFMachPortInvalidate(port) } }
    }
  }
}

@MainActor func after(_ seconds: Double, _ work: @escaping @MainActor () -> Void) {
  DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { MainActor.assumeIsolated(work) }
}
