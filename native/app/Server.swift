// The app's own socket: owner-only, one request per connection, one line of JSON each. docs/PROTOCOL.md has the requests.
import AppKit

/// Which of the fields is there says what is asked for.
private struct Request: Decodable {
  struct Window: Decodable {
    let pid: pid_t
    let windowId: CGWindowID?
    let again: Bool?
    let only: Bool?
    let at: [Double]?
    let inspect: Bool?
    let skipTableCells: Bool?
    let ignorePid: pid_t?
    let anyAbove: Bool?
  }
  struct Forward: Decodable { let holdsKeys: Bool }
  let user: Bool?
  let lock: Bool?
  let screen: Bool?
  let look: Look.Request?
  let focus: Window?
  let windowState: Window?
  let coverAt: Window?
  let cell: Window?
  let makeKey: Window?
  let bringForward: Window?
  let keepBack: FrontGuard.App?
  let letForward: Forward?
  let reopen: pid_t?
  let quit: pid_t?

  let pid: pid_t?
  let windowId: CGWindowID?
  let click: Click?
  let keys: [KeyPress]?
  let mouse: [Double]?
  let strokes: [[Double]]?
  let ms: Double?
}

private let maxRequest = 4 << 20

final class Server {
  private let path: String
  /// There is one hand: what it does waits for each other.
  private let hand = DispatchQueue(label: "dev.tavix.vixi.hand", qos: .userInteractive)

  init(path: String) { self.path = path }

  func start() throws {
    unlink(path)
    let listener = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    guard path.utf8.count < MemoryLayout.size(ofValue: address.sun_path) else {
      throw PenError(code: "invalid", message: "the socket path is too long")
    }
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
    let size = socklen_t(MemoryLayout<sockaddr_un>.size)
    // Created for the owner only, rather than narrowed afterwards.
    let mask = umask(0o177)
    let bound = withUnsafePointer(to: &address) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, size) }
    }
    umask(mask)
    guard bound == 0, listen(listener, 16) == 0 else {
      let err = errno
      close(listener)
      throw PenError(code: "socket", message: String(cString: strerror(err)))
    }
    Thread.detachNewThread { [self] in
      while true {
        let peer = accept(listener, nil, nil)
        guard peer >= 0 else {
          // Out of file descriptors, for one: no reason to spin.
          Thread.sleep(forTimeInterval: 0.05)
          continue
        }
        var user: uid_t = 0
        var group: gid_t = 0
        guard getpeereid(peer, &user, &group) == 0, user == getuid() else {
          close(peer)
          continue
        }
        Thread.detachNewThread { [self] in serve(Peer(peer)) }
      }
    }
  }

  private func serve(_ peer: Peer) {
    guard let line = peer.readLine(max: maxRequest) else { return }
    guard let request = try? JSONDecoder().decode(Request.self, from: line) else {
      return peer.send(["code": "invalid", "error": "not a request"])
    }
    if request.lock != nil {
      peer.send(["locked": isLocked])
    } else if request.user != nil {
      let front = FrontGuard.pendingFront() ?? KeyWindow.users
      let pause = onMain { KeyHold.pause }
      peer.send(["idleMs": pause * 1000, "pid": front?.pid, "windowId": front?.window, "locked": isLocked])
    } else if request.screen != nil {
      peer.send(["apps": Screen.apps?.map { ["id": $0.id, "name": $0.name] }])
    } else if let look = request.look {
      peer.send(Look.answer(look) { peer.isGone })
    } else if let window = request.focus {
      let focus = Focus(pid: window.pid, window: window.windowId ?? 0)
      peer.send([
        "password": focus.password, "here": focus.isHere, "nowhere": focus.isNowhere,
        "cell": focus.isInCell, "fileDialog": focus.isInFileDialog, "frame": focus.frame,
      ])
    } else if let window = request.windowState {
      let state = Focus.windowState(
        pid: window.pid, window: window.windowId ?? 0,
        inspect: window.inspect ?? false, skipTableCells: window.skipTableCells ?? false)
      peer.send([
        "blank": state.blank, "complete": state.complete, "documentKnown": state.documentKnown,
        "cgTitle": state.cgTitle, "axTitle": state.axTitle, "document": state.document,
        "parentDocument": state.parentDocument,
        "elements": state.elements.isEmpty ? nil : state.elements,
      ])
    } else if let window = request.coverAt, let at = window.at, at.count == 2 {
      let point = CGPoint(x: at[0], y: at[1])
      let clear = SkyLight.coverAt(
        pid: window.pid, window: window.windowId ?? 0, at: point, ignorePid: window.ignorePid,
        anyAbove: window.anyAbove ?? false)
      peer.send(["clear": clear])
    } else if let window = request.cell, let at = window.at, at.count == 2 {
      let point = CGPoint(x: at[0], y: at[1])
      peer.send(["cell": Focus.cell(pid: window.pid, window: window.windowId ?? 0, at: point)])
    } else if let window = request.bringForward {
      KeyWindow.bringForward(window.pid, window.windowId, only: window.only == true)
      peer.send(["ok": true])
    } else if let app = request.keepBack {
      let id = onMain {
        FrontGuard.shared.keep(
          app,
          onChosen: { pid, windowId in
            peer.send(["chosen": ["pid": pid, "windowId": windowId]])
          },
          onLeft: { pid in
            peer.send(["left": ["pid": pid]])
          })
      }
      peer.send(["ok": true])
      peer.waitForEnd()
      // Not on the main thread: an app that hangs must not keep the guard from its other work.
      onMain { FrontGuard.shared.release(id) }.forEach(KeyWindow.release)
    } else if let forward = request.letForward {
      let users = KeyWindow.place
      let (lifted, hold): (Bool, KeyHold?) = onMain {
        FrontGuard.shared.lift()
        guard forward.holdsKeys else { return (true, nil) }
        guard let h = KeyHold() else {
          FrontGuard.shared.endLift(staying: false)
          return (false, nil)
        }
        return (true, h)
      }
      guard lifted else {
        return peer.send(["ok": false, "code": "hold_failed", "error": "could not hold user keyboard"])
      }
      peer.send(["ok": true])
      peer.waitForEnd()
      let isBack = hold == nil || KeyWindow.isBack(users)
      // Whoever wants the front next waits for these keys too.
      let handedOver = DispatchSemaphore(value: 0)
      onMain {
        FrontGuard.shared.endLift(staying: !forward.holdsKeys)
        guard let hold else { return _ = handedOver.signal() }
        hold.end(isBack: isBack) { handedOver.signal() }
      }
      handedOver.wait()
    } else if let app = request.reopen {
      answer(peer) { try Dock.reopen(app) }
    } else if let app = request.quit {
      answer(peer) { try Dock.quit(app) }
    } else {
      hand.async { self.answer(peer) { try self.input(request, from: peer) } }
      peer.waitForEnd()
    }
  }

  private func answer(_ peer: Peer, _ work: () throws -> Void) {
    do {
      try work()
      peer.send(["ok": true])
    } catch let error as PenError {
      peer.send(["code": error.code, "error": error.message])
    } catch {
      peer.send(["code": "failed", "error": "\(error)"])
    }
  }

  private func input(_ request: Request, from peer: Peer) throws {
    // It may have waited for another agent's stroke, and been cancelled since.
    if peer.isGone { throw PenError(code: "stopped", message: "stopped") }
    if let window = request.makeKey, let number = window.windowId {
      try KeyWindow.moveForAgent(in: window.pid, to: number, again: window.again ?? false)
      return
    }
    guard let window = request.windowId else {
      throw PenError(code: "invalid", message: "not a request")
    }
    if let click = request.click {
      try click.send(to: window, expectedPid: request.pid) { peer.isGone }
    } else if let keys = request.keys {
      let mouse = request.mouse.flatMap { $0.count == 2 ? CGPoint(x: $0[0], y: $0[1]) : nil }
      try Keys.press(keys, window: window, expectedPid: request.pid, mouse: mouse) { peer.isGone }
    } else {
      let job = try PenJob(
        window: window, expectedPid: request.pid, strokes: request.strokes ?? [], ms: request.ms)
      try Pen(job, stopped: { peer.isGone }) { peer.send(["at": [$0.x, $0.y]]) }.draw()
    }
  }
}

/// Behind the lock screen macOS shows nobody what is in a window, and drops what is typed there without a word.
/// Returns `nil` when session state cannot be queried so callers can fail closed.
var isLocked: Bool? {
  guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return nil }
  return session["CGSSessionScreenIsLocked"] as? Bool ?? false
}

func onMain<T: Sendable>(_ work: @MainActor () -> T) -> T {
  DispatchQueue.main.sync { MainActor.assumeIsolated(work) }
}

/// The other end of a connection. Nothing more is expected of it after its line: whatever comes next, it is gone.
private final class Peer {
  private let handle: FileHandle
  private let lock = NSLock()
  private var hasLeft = false

  init(_ descriptor: Int32) { handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true) }

  /// Also when it has closed its end, which nobody is told who does not read or write.
  var isGone: Bool {
    var state = pollfd(fd: handle.fileDescriptor, events: Int16(POLLIN), revents: 0)
    var byte: UInt8 = 0
    if poll(&state, 1, 0) > 0 {
      let count = recv(state.fd, &byte, 1, MSG_PEEK | MSG_DONTWAIT)
      if count == 0 || count < 0 && errno != EAGAIN && errno != EINTR { leave() }
    }
    return lock.withLock { hasLeft }
  }

  /// Not FileHandle's read(upToCount:), which waits until it has that many bytes.
  func readLine(max: Int) -> Data? {
    var chunk = [UInt8](repeating: 0, count: 65_536)
    var line = Data()
    while true {
      let count = read(handle.fileDescriptor, &chunk, chunk.count)
      if count < 0 && errno == EINTR { continue }
      guard count > 0 else { return nil }
      if let nl = chunk[..<count].firstIndex(of: 0x0A) {
        guard line.count + nl + 1 <= max else { return nil }
        line.append(contentsOf: chunk[...nl])
        return line
      }
      guard line.count + count <= max else { return nil }
      line.append(contentsOf: chunk[..<count])
    }
  }

  /// Leaves out what is nil. Thread-safe against concurrent notifications and disconnect.
  func send(_ fields: [String: Any?]) {
    let known = fields.compactMapValues { $0 }
    // A number that is infinite would not fail but end the program.
    guard JSONSerialization.isValidJSONObject(known),
      var answer = try? JSONSerialization.data(withJSONObject: known)
    else { return }
    answer.append(0x0A)
    lock.withLock {
      guard !hasLeft else { return }
      do { try handle.write(contentsOf: answer) } catch { hasLeft = true }
    }
  }

  func waitForEnd() {
    var byte: UInt8 = 0
    while true {
      let count = read(handle.fileDescriptor, &byte, 1)
      if count < 0 && errno == EINTR { continue }
      break
    }
    leave()
  }

  private func leave() { lock.withLock { hasLeft = true } }
}
