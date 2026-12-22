// What has the keyboard in a window. The daemon asks right before anything is typed: a click, a Tab or the page itself may
// have moved the focus since the agent last read the window. It keeps text out of password fields, and puts the cursor where
// the typing goes.
import AppKit

struct Focus {
  /// Whether it is a password field, in whichever window of the app. Nil when the app does not say which control it is, or when
  /// the keyboard is in another window and not in a password field.
  var password: Bool?
  /// Whether it is in that window.
  var isHere = false
  /// Whether nothing in the app has it, as in a new LibreOffice document.
  var isNowhere = false
  /// Whether it is in a cell of a spreadsheet, and not in the text of one.
  var isInCell = false
  /// Whether it is in an Open or Save dialog, which another process shows for the app.
  var isInFileDialog = false
  /// Where typed text goes, as x, y, width and height in the window's own points: that control, or the insertion point in
  /// a text area.
  var frame: [CGFloat]?

  /// Roles an app reports when it does not say which control inside has the focus.
  private static let vague = [
    kAXApplicationRole, kAXWindowRole, kAXGroupRole, kAXScrollAreaRole, kAXUnknownRole, "AXWebArea",
  ]

  /// Of an app, if the keyboard is in that window of it.
  init(pid: pid_t, window: CGWindowID) {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    var value: CFTypeRef?
    isNowhere = AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value) == .noValue
    guard let focused = AXUIElement.from(value) else { return }
    let role: String = focused.value(kAXRoleAttribute) ?? kAXUnknownRole
    let isSecret =
      focused.value(kAXSubroleAttribute) == kAXSecureTextFieldSubrole
      || role.hasPrefix("AXText") && focused.isNamedAsSecret
    // Wherever it is: no password field of the app gets any text.
    if isSecret { password = true }
    isInFileDialog = focused.fileDialog != nil
    guard let home = focused.element(kAXWindowAttribute), home.windowNumber == window,
      !Self.vague.contains(role)
    else { return }
    isHere = true
    password = isSecret
    isInCell = !isSecret && focused.cellAddress != nil
    if let box = focused.insertionPoint ?? focused.frame, let origin = home.frame?.origin {
      frame = [box.minX - origin.x, box.minY - origin.y, box.width, box.height]
    }
  }

  /// The address of the spreadsheet cell at a point of a window, also of an empty one, if the app says so.
  static func cell(pid: pid_t, window: CGWindowID, at point: CGPoint) -> String? {
    guard let origin = SkyLight.frame(of: window)?.origin else { return nil }
    let place = CGPoint(x: origin.x + point.x, y: origin.y + point.y)
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    var found: AXUIElement?
    AXUIElementCopyElementAtPosition(app, Float(place.x), Float(place.y), &found)
    guard let found, found.element(kAXWindowAttribute)?.windowNumber == window,
      let address = found.cellAddress, let table = found.element(kAXParentAttribute)
    else { return nil }
    // A chart or a picture covers cells, and the app names the one behind it. After a chart was edited LibreOffice may list
    // nothing on the sheet, not even its cells, and then nobody can tell.
    let onSheet: [AXUIElement] = table.element(kAXParentAttribute)?.value(kAXChildrenAttribute) ?? []
    let there = onSheet.filter { $0.frame?.contains(place) == true }
    return there.count == 1 && CFEqual(there[0], table) ? address : nil
  }
}

extension AXUIElement {
  /// There is no public way from a window to its number.
  private static let numberOf = dlsym(
    UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow"
  ).map {
    unsafeBitCast(
      $0, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self)
  }

  /// Of a window.
  var windowNumber: CGWindowID? {
    var number: CGWindowID = 0
    guard Self.numberOf?(self, &number) == .success else { return nil }
    return number
  }

  /// The process that shows the Open or Save dialog this is in. Other parts of macOS that show something in an app's window,
  /// such as saved passwords, are none, and nobody but Apple can put a program under this path.
  var fileDialog: pid_t? {
    guard let windowNumber, let owner = SkyLight.pid(of: windowNumber) else { return nil }
    var path = [CChar](repeating: 0, count: Int(MAXPATHLEN))
    guard proc_pidpath(owner, &path, UInt32(path.count)) > 0 else { return nil }
    let program = String(cString: path)
    let isOne =
      program.hasPrefix("/System/Library/")
      && program.hasSuffix("/com.apple.appkit.xpc.openAndSavePanelService")
    return isOne ? owner : nil
  }

  func value<T>(_ attribute: String) -> T? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(self, attribute as CFString, &value)
    return value as? T
  }

  func element(_ attribute: String) -> AXUIElement? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(self, attribute as CFString, &value)
    return Self.from(value)
  }

  static func from(_ value: CFTypeRef?) -> AXUIElement? {
    guard let value, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
  }

  /// Of a cell, as LibreOffice shows its sheets: a text field that is right in the table and has its address for a title. A web
  /// page can call anything that, so none of it counts.
  var cellAddress: String? {
    guard value(kAXRoleAttribute) == kAXTextFieldRole, let title: String = value(kAXTitleAttribute),
      title.range(of: "^[A-Z]{1,3}[1-9][0-9]{0,6}$", options: .regularExpression) != nil,
      let table = element(kAXParentAttribute), table.value(kAXRoleAttribute) == kAXTableRole
    else { return nil }
    let parents = sequence(first: table) { $0.element(kAXParentAttribute) }
    return parents.prefix(50).contains { $0.value(kAXRoleAttribute) == "AXWebArea" } ? nil : title
  }

  var frame: CGRect? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(self, "AXFrame" as CFString, &value)
    return CGRect(value)
  }

  /// Some password fields are ordinary text fields with a telling name. As in src/passwords.ts.
  var isNamedAsSecret: Bool {
    let title = element(kAXTitleUIElementAttribute)
    let names: [String?] = [
      value(kAXTitleAttribute), value(kAXDescriptionAttribute), value(kAXPlaceholderValueAttribute),
      title?.value(kAXValueAttribute), title?.value(kAXTitleAttribute),
    ]
    let secret = #"(?i)\b(password|passcode|passphrase|pin)\b"#
    return names.contains { $0?.range(of: secret, options: .regularExpression) != nil }
  }

  /// Of a text area, unless it is scrolled out of view. In a field of one line the field itself is close enough.
  var insertionPoint: CGRect? {
    guard let role: String = value(kAXRoleAttribute), role == kAXTextAreaRole else { return nil }
    var (range, bounds): (CFTypeRef?, CFTypeRef?)
    AXUIElementCopyAttributeValue(self, kAXSelectedTextRangeAttribute as CFString, &range)
    guard let range else { return nil }
    AXUIElementCopyParameterizedAttributeValue(
      self, kAXBoundsForRangeParameterizedAttribute as CFString, range, &bounds)
    guard let line = CGRect(bounds), line.height > 1, let frame,
      frame.contains(CGPoint(x: line.midX, y: line.midY))
    else { return nil }
    return line
  }
}

extension CGRect {
  fileprivate init?(_ value: CFTypeRef?) {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    self = .zero
    guard AXValueGetValue((value as! AXValue), .cgRect, &self),
      [minX, minY, width, height].allSatisfy(\.isFinite)
    else { return nil }
  }
}
