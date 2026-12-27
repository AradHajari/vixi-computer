// The overlay's side of docs/PROTOCOL.md "Overlay": one JSON object per line, commands in, events out.
import Foundation

enum OverlayState: String, Decodable {
  case active, idle, takeover, stopped
}

enum CursorAction: String, Decodable {
  case move, click, dblclick, rightclick, type, scroll, hover, drag
}

/// The bar's and banner's words, already in the user's language.
struct Strings: Decodable {
  var using = "Vixi is using this window"
  var takeover = "Take over"
  var stop = "Stop"
  var control = "You're in control"
  var handback = "Hand back to Vixi"
  var stopped = "Vixi stopped"
  var resume = "Let Vixi continue"
  var dismiss = "Dismiss"
  var working = "Working…"
  var stillWorking = "Still working…"
  var `continue` = "Continue"
  var show = "Show it"
  var floatOff = "Turn off floating previews"
  var rtl = false
}

struct Point: Decodable {
  let x: Double
  let y: Double

  var cg: CGPoint? { x.isFinite && y.isFinite ? CGPoint(x: x, y: y) : nil }
}

struct CursorMessage: Decodable {
  var action: CursorAction = .move
  var label = ""
  var at: Point?
  var to: Point?
  var up = false
  /// The pen is moving: follow it, with no glide or ripple, until the updates stop.
  var live = false
  /// How long a drag takes, so that the cursor moves with it.
  var ms = 0.0

  private enum Key: String, CodingKey { case action, label, at, to, up, live, ms }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: Key.self)
    action = try c.decodeIfPresent(CursorAction.self, forKey: .action) ?? .move
    label = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
    at = try c.decodeIfPresent(Point.self, forKey: .at)
    to = try c.decodeIfPresent(Point.self, forKey: .to)
    up = try c.decodeIfPresent(Bool.self, forKey: .up) ?? false
    live = try c.decodeIfPresent(Bool.self, forKey: .live) ?? false
    ms = try c.decodeIfPresent(Double.self, forKey: .ms) ?? 0
  }
}

enum Command {
  case strings(Strings)
  case set(window: UInt32, state: OverlayState, app: String)
  case cursor(window: UInt32, id: Int?, message: CursorMessage)
  case handoff(window: UInt32, message: String?)
  case interactive(Bool)
  case remove(window: UInt32)
  case float(chat: String, id: Int?, message: FloatMessage?, picture: FloatPicture?)

  private struct Raw: Decodable {
    let op: String
    let windowId: UInt32?
    let id: Int?
    let state: OverlayState?
    let app: String?
    let strings: Strings?
    let cursor: CursorMessage?
    let open: Bool?
    let message: String?
    let on: Bool?
    let chat: String?
  }

  static func parse(_ line: String) -> Command? {
    guard let raw = try? JSONDecoder().decode(Raw.self, from: Data(line.utf8)) else { return nil }
    switch raw.op {
    case "strings": return raw.strings.map(Command.strings)
    case "interactive": return raw.on.map(Command.interactive)
    case "float":
      let message = try? JSONDecoder().decode(FloatMessage.self, from: Data(line.utf8))
      return raw.chat.map {
        .float(chat: $0, id: raw.id, message: message, picture: message?.picture.flatMap(FloatPicture.init))
      }
    default: break
    }
    guard let window = raw.windowId else { return nil }
    switch raw.op {
    case "set": return .set(window: window, state: raw.state ?? .active, app: raw.app ?? "")
    case "cursor":
      return raw.cursor.map { .cursor(window: window, id: raw.id, message: $0) }
    case "handoff":
      return .handoff(window: window, message: raw.open == false ? nil : (raw.message ?? ""))
    case "remove": return .remove(window: window)
    default: return nil
    }
  }
}

enum Event {
  /// How long the pointer takes to arrive, and whether anyone can see it do so.
  case cursor(id: Int, ms: Int, visible: Bool)
  case button(window: UInt32, action: String)
  case windowClosed(UInt32)
  case float(id: Int, wants: Bool)
  case floatButton(chat: String, card: Int, view: String, action: String)

  func send() {
    let fields: [String: Any]
    switch self {
    case .cursor(let id, let ms, let visible):
      fields = ["event": "cursor", "id": id, "ms": ms, "visible": visible]
    case .button(let window, let action):
      fields = ["event": "button", "windowId": window, "action": action]
    case .windowClosed(let window):
      fields = ["event": "window_closed", "windowId": window]
    case .float(let id, let wants):
      fields = ["event": "float", "id": id, "wants": wants]
    case .floatButton(let chat, let card, let view, let action):
      fields = ["event": "float_button", "chat": chat, "card": card, "view": view, "action": action]
    }
    guard var line = try? JSONSerialization.data(withJSONObject: fields) else { return }
    line.append(0x0A)
    // The daemon may be gone already; stdin's end of file is what ends this process.
    try? FileHandle.standardOutput.write(contentsOf: line)
  }
}
