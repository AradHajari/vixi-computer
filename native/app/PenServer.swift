// The app's own socket: owner-only, one request per connection, one line of JSON each. A pen job, {"windowId","strokes":
// [[x,y,x,y…],…],"ms"}, gets {"at":[x,y]} as the pen moves, then {"ok":true} or {"code","error"}; closing the connection lifts
// the pen. {"windowId","click":{"at":[x,y],"count","isRight","modifiers"}} and {"windowId","keys":[{"key","modifiers"}…]} get
// the same answer. {"focus":{"pid","windowId"}} gets {"password":true|false,"frame":[x,y,w,h]} without what the app does not
// say.
import Foundation

private struct Question: Decodable {
  struct Window: Decodable {
    let pid: pid_t
    let windowId: UInt32
  }
  let focus: Window
}

private let maxRequest = 4 << 20
private let maxPoints = 100_000

private struct Input: Decodable {
  let windowId: UInt32
  let keys: [KeyPress]?
  let click: Click?
}

private struct Request: Decodable {
  let windowId: UInt32
  let strokes: [[Double]]
  let ms: Double

  func job() throws -> PenJob {
    let points = strokes.map { flat in
      stride(from: 0, to: flat.count - 1, by: 2).map { CGPoint(x: flat[$0], y: flat[$0 + 1]) }
    }
    guard !points.isEmpty, points.allSatisfy({ $0.count > 1 }),
      points.reduce(0, { $0 + $1.count }) <= maxPoints
    else { throw PenError(code: "invalid", message: "a stroke needs at least two points") }
    return PenJob(window: windowId, strokes: points, duration: min(max(ms, 0), 10_000) / 1000)
  }
}

final class PenServer {
  private let path: String
  /// There is one hand: jobs wait for each other.
  private let pen = DispatchQueue(label: "dev.tavix.vixi.pen", qos: .userInteractive)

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
    guard bound == 0, listen(listener, 4) == 0 else {
      throw PenError(code: "socket", message: String(cString: strerror(errno)))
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
        Thread.detachNewThread { [self] in serve(peer) }
      }
    }
  }

  private func serve(_ peer: Int32) {
    let client = FileHandle(fileDescriptor: peer, closeOnDealloc: true)
    // Not FileHandle's read(upToCount:), which waits until it has that many bytes.
    var chunk = [UInt8](repeating: 0, count: 65_536)
    var line = Data()
    while line.last != 0x0A {
      let count = read(peer, &chunk, chunk.count)
      guard count > 0, line.count + count <= maxRequest else { return }
      line.append(contentsOf: chunk[..<count])
    }
    let gone = Flag()
    let send = { (fields: [String: Any]) in
      guard var answer = try? JSONSerialization.data(withJSONObject: fields) else { return }
      answer.append(0x0A)
      do { try client.write(contentsOf: answer) } catch { gone.raise() }
    }
    if let window = try? JSONDecoder().decode(Question.self, from: line).focus {
      let focus = Focus(pid: window.pid, window: window.windowId)
      try? client.write(contentsOf: JSONEncoder().encode(focus) + [0x0A])
      return
    }
    pen.async {
      do {
        if let input = try? JSONDecoder().decode(Input.self, from: line),
          input.keys != nil || input.click != nil
        {
          try input.click?.send(to: input.windowId)
          if let keys = input.keys {
            try Keys.press(keys, window: input.windowId) { gone.raised }
          }
          return send(["ok": true])
        }
        guard let request = try? JSONDecoder().decode(Request.self, from: line) else {
          throw PenError(code: "invalid", message: "not a pen job")
        }
        try Pen(request.job(), stopped: { gone.raised }) { send(["at": [$0.x, $0.y]]) }.draw()
        send(["ok": true])
      } catch let error as PenError {
        send(["code": error.code, "error": error.message])
      } catch {
        send(["code": "failed", "error": "\(error)"])
      }
    }
    // Nothing more is expected: whatever ends this read, the client is gone. The handle closes the socket when it goes, so it
    // has to outlast the read: a new connection could be given the same number.
    withExtendedLifetime(client) {
      _ = read(peer, &chunk, 1)
      gone.raise()
    }
  }
}

private final class Flag {
  private let lock = NSLock()
  private var up = false

  var raised: Bool { lock.withLock { up } }
  func raise() { lock.withLock { up = true } }
}
