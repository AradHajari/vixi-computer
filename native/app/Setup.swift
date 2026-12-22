// `vixi-computer setup`: asks for everything macOS wants to be asked about, one prompt after another, while the user is
// expecting it. Nothing else in Vixi ever raises a system prompt, so none can take the keyboard in the middle of work.
import AppKit
import ScreenCaptureKit

enum Setup {
  /// Asks for each missing permission in turn and ends when all are given, or after five minutes.
  static func run() async -> Bool {
    let deadline = Date(timeIntervalSinceNow: 300)
    if !AXIsProcessTrusted() {
      let prompt = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
      _ = AXIsProcessTrustedWithOptions([prompt: true] as CFDictionary)
      while !AXIsProcessTrusted() {
        guard await pause(until: deadline) else { return false }
      }
    }
    if !screenRecordingIsOn() {
      CGRequestScreenCaptureAccess()
      while !screenRecordingIsOn() {
        guard await pause(until: deadline) else { return false }
      }
    }
    return await captureOnce()
  }

  /// A process keeps the answer it first got, so a new one is asked every time.
  private static func screenRecordingIsOn() -> Bool {
    let check = Process()
    check.executableURL = Bundle.main.executableURL
    check.arguments = ["--can-record"]
    guard (try? check.run()) != nil else { return false }
    check.waitUntilExit()
    return check.terminationStatus == 0
  }

  /// macOS asks once more when an app first captures without the system's window picker: that is this capture.
  private static func captureOnce() async -> Bool {
    guard #available(macOS 14, *) else { return true }
    guard
      let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
      let display = content.displays.first
    else { return false }
    let small = SCStreamConfiguration()
    small.width = 16
    small.height = 16
    let filter = SCContentFilter(display: display, excludingWindows: [])
    return (try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: small)) != nil
  }

  private static func pause(until deadline: Date) async -> Bool {
    try? await Task.sleep(nanoseconds: 700_000_000)
    return Date() < deadline
  }
}
