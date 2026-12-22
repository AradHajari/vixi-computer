// The main program of "Vixi Computer Use.app", the one part of Vixi that macOS grants Accessibility and Screen Recording.
//
// It does three things. It runs cua-driver, which inherits the app's permissions, as a child for as long as it lives itself.
// It keeps the user's keyboard theirs (FrontGuard.swift, KeyHold.swift, KeyWindow.swift). And it sends the input that
// cua-driver cannot: a pen stroke is one press, a move for every point, and one release, where the driver has only straight
// drags, and clicks and keys are for windows whose app does not say what is in them. All of it is posted to the target window
// only: the user's pointer, frontmost app and window order stay as they are. The event recipe is cua-driver's background drag
// (MIT, Cua AI).
import AppKit

signal(SIGPIPE, SIG_IGN)

let arguments = CommandLine.arguments
if arguments.contains("--can-record") { exit(CGPreflightScreenCaptureAccess() ? 0 : 1) }
if arguments.contains("--setup") {
  Task { exit(await Setup.run() ? 0 : 1) }
  NSApplication.shared.run()
}
guard let flag = arguments.firstIndex(of: "--sockets"), arguments.count > flag + 1 else {
  FileHandle.standardError.write(Data("vixi-computer starts this app; see vixi-computer --help\n".utf8))
  exit(64)
}
let sockets = URL(fileURLWithPath: arguments[flag + 1], isDirectory: true)

// Whatever it and the driver create, their sockets included, is the user's alone.
umask(0o077)

let driver = Process()
driver.executableURL = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/cua-driver")
driver.arguments = [
  "serve", "--socket", sockets.appendingPathComponent("driver.sock").path,
  "--embedded", "--no-permissions-gate", "--no-overlay",
]
driver.environment = ProcessInfo.processInfo.environment.merging([
  "CUA_DRIVER_RS_TELEMETRY_ENABLED": "0", "CUA_DRIVER_RS_UPDATE_CHECK": "0",
]) { $1 }
// One without the other is of no use: the daemon starts the app again when it next needs it.
driver.terminationHandler = { exit($0.terminationStatus) }

do {
  try Server(path: sockets.appendingPathComponent("app.sock").path).start()
  try driver.run()
} catch {
  FileHandle.standardError.write(Data("\(error)\n".utf8))
  exit(1)
}

let quit = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signal(SIGTERM, SIG_IGN)
quit.setEventHandler { driver.terminate() }
quit.resume()

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
