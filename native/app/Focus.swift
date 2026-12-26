// What has the keyboard in a window. The daemon asks right before anything is typed: a click, a Tab or the page itself may
// have moved the focus since the agent last read the window. It keeps text out of password fields, and puts the cursor where
// the typing goes.
import AppKit

struct WindowProbe {
  let blank: Bool
  let cgTitle: String?
  let axTitle: String?
  let document: String?
}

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
    isNowhere =
      AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &value)
      == .noValue
    guard let focused = AXUIElement.from(value) else { return }
    let attrs = focused.batchAttributes([
      kAXRoleAttribute, kAXSubroleAttribute, kAXWindowAttribute,
    ])
    // Preserve fail-closed password status (`nil`) if role or subrole cannot be verified due to an AX error,
    // and never discard a positive secure-subrole or secret-name match when the other attribute failed.
    let roleOpt: String?? =
      attrs?[kAXRoleAttribute]?.optionalString ?? focused.checkedString(kAXRoleAttribute)
    let subroleOpt: String?? =
      attrs?[kAXSubroleAttribute]?.optionalString ?? focused.checkedString(kAXSubroleAttribute)
    if case .some(kAXSecureTextFieldSubrole) = subroleOpt { password = true }
    if case .some(let roleName?) = roleOpt, roleName.hasPrefix("AXText"), focused.isNamedAsSecret {
      password = true
    }
    guard let roleVal = roleOpt, subroleOpt != nil else { return }
    let role = roleVal ?? kAXUnknownRole
    let isSecret = password == true
    // Wherever it is: no password field of the app gets any text.
    if isSecret { password = true }
    isInFileDialog = focused.fileDialog != nil
    let home: AXUIElement? =
      attrs != nil
      ? attrs?[kAXWindowAttribute]?.optionalElement
      : focused.element(kAXWindowAttribute)
    guard let home, home.windowNumber == window, !Self.vague.contains(role)
    else { return }
    isHere = true
    password = isSecret
    isInCell = !isSecret && focused.cellAddress != nil
    if let box = focused.insertionPoint ?? focused.frame, let origin = home.frame?.origin {
      frame = [box.minX - origin.x, box.minY - origin.y, box.width, box.height]
    }
  }

  /// A live check of a window's title, document and whether it exposes no non-chrome AX controls.
  /// Any AX ambiguity fails closed (`blank: false`) so the daemon falls back to a full driver read.
  static func windowState(pid: pid_t, window: CGWindowID) -> WindowProbe {
    let notBlank = WindowProbe(blank: false, cgTitle: nil, axTitle: nil, document: nil)
    guard
      let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], window) as? [[String: Any]])?
        .first,
      info[kCGWindowOwnerPID as String] as? pid_t == pid
    else {
      return notBlank
    }
    let cgTitle = info[kCGWindowName as String] as? String
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawWindows: CFTypeRef?
    guard
      AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
      let rawList = rawWindows,
      let windows = AXUIElement.elements(from: rawList),
      let win = windows.first(where: {
        AXUIElementSetMessagingTimeout($0, 0.25)
        return $0.windowNumber == window
      })
    else {
      return WindowProbe(blank: false, cgTitle: cgTitle, axTitle: nil, document: nil)
    }
    AXUIElementSetMessagingTimeout(win, 0.25)
    let chromeAttrs = [
      kAXCloseButtonAttribute, kAXMinimizeButtonAttribute, kAXZoomButtonAttribute,
      "AXFullScreenButton", kAXToolbarButtonAttribute,
    ]
    guard
      let winAttrs = win.batchAttributes(
        [kAXTitleAttribute, kAXDocumentAttribute, kAXChildrenAttribute] + chromeAttrs)
    else {
      return WindowProbe(blank: false, cgTitle: cgTitle, axTitle: nil, document: nil)
    }
    let axTitleOpt = winAttrs[kAXTitleAttribute]?.optionalString
    let documentOpt = winAttrs[kAXDocumentAttribute]?.optionalString
    let axTitle = axTitleOpt ?? nil
    let document = documentOpt ?? nil
    let structured = WindowProbe(
      blank: false, cgTitle: cgTitle, axTitle: axTitle, document: document)
    guard
      axTitleOpt != nil,
      documentOpt != nil,
      let children = winAttrs[kAXChildrenAttribute]?.optionalChildren,
      children.count <= 16
    else {
      return structured
    }
    let chromeElements: [AXUIElement] = chromeAttrs.compactMap { winAttrs[$0]?.optionalElement }
    let chromeButtons: Set<String> = [
      kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXFullScreenButtonSubrole,
      kAXZoomButtonSubrole, kAXToolbarButtonSubrole,
    ]
    let knownTitles = Set([axTitle, cgTitle].compactMap { $0 }.filter { !$0.isEmpty })
    let childAttrNames = [
      kAXRoleAttribute, kAXSubroleAttribute, kAXChildrenAttribute, kAXTitleAttribute,
      kAXValueAttribute, kAXDescriptionAttribute, kAXDocumentAttribute,
    ]
    for child in children {
      // Skip known title-bar chrome buttons already identified on the window without extra child IPCs.
      if chromeElements.contains(where: { CFEqual($0, child) }) { continue }
      AXUIElementSetMessagingTimeout(child, 0.25)
      guard let attrs = child.batchAttributes(childAttrNames),
        let role = attrs[kAXRoleAttribute]?.optionalString ?? nil
      else { return structured }
      if role == kAXButtonRole {
        guard let sub = attrs[kAXSubroleAttribute]?.optionalString ?? nil,
          chromeButtons.contains(sub)
        else { return structured }
        // Traffic-light chrome buttons (e.g. AXFullScreenButton) may return an AX error or a macOS tile-menu placeholder child.
        continue
      }
      guard let grand = attrs[kAXChildrenAttribute]?.optionalChildren, grand.isEmpty else {
        return structured
      }
      if role == kAXStaticTextRole {
        guard let valOpt = attrs[kAXValueAttribute]?.optionalString,
          let lblOpt = attrs[kAXTitleAttribute]?.optionalString,
          let descOpt = attrs[kAXDescriptionAttribute]?.optionalString
        else { return structured }
        let val = valOpt ?? ""
        let lbl = lblOpt ?? ""
        let desc = descOpt ?? ""
        guard val.isEmpty || knownTitles.contains(val),
          lbl.isEmpty || knownTitles.contains(lbl),
          desc.isEmpty || knownTitles.contains(desc)
        else { return structured }
      } else if role == kAXGroupRole || role == kAXUnknownRole {
        for attr in [
          kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXDocumentAttribute,
        ] {
          guard let valOpt = attrs[attr]?.optionalString, (valOpt ?? "").isEmpty else {
            return structured
          }
        }
      } else {
        return structured
      }
    }
    return WindowProbe(blank: true, cgTitle: cgTitle, axTitle: axTitle, document: document)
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

  enum BatchAttr {
    case value(Any)
    case absent
    case error

    /// Returns `.some(nil)` when absent, `.some(str)` when a String, and `nil` on AX error or non-String value.
    var optionalString: String?? {
      switch self {
      case .absent: return .some(nil)
      case .value(let raw):
        guard let str = raw as? String else { return nil }
        return .some(str)
      case .error: return nil
      }
    }

    /// Returns `[]` when absent, `[AXUIElement]` when every member is a real AXUIElement, and `nil` otherwise.
    var optionalChildren: [AXUIElement]? {
      switch self {
      case .absent: return []
      case .value(let raw): return AXUIElement.elements(from: raw)
      case .error: return nil
      }
    }

    var optionalElement: AXUIElement? {
      guard case .value(let raw) = self else { return nil }
      let cf = raw as AnyObject
      guard CFGetTypeID(cf) == AXUIElementGetTypeID() else { return nil }
      return (cf as! AXUIElement)
    }
  }

  /// Validates every element of an AX array via `CFGetTypeID` (Swift's `as? [AXUIElement]` accepts any `AnyObject`).
  static func elements(from raw: Any) -> [AXUIElement]? {
    guard let list = raw as? [Any] else { return nil }
    var out: [AXUIElement] = []
    out.reserveCapacity(list.count)
    for item in list {
      let cf = item as AnyObject
      guard CFGetTypeID(cf) == AXUIElementGetTypeID() else { return nil }
      out.append(cf as! AXUIElement)
    }
    return out
  }

  /// Returns `.some(nil)` when absent, `.some(str)` when a String, and `nil` on AX error or non-String value.
  func checkedString(_ attribute: String) -> String?? {
    var raw: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(self, attribute as CFString, &raw)
    if err == .noValue || err == .attributeUnsupported { return .some(nil) }
    guard err == .success else { return nil }
    guard let raw else { return .some(nil) }
    guard let str = raw as? String else { return nil }
    return .some(str)
  }

  func batchAttributes(_ names: [String]) -> [String: BatchAttr]? {
    var raw: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(self, names as CFArray, [], &raw)
    guard err == .success, let list = raw as? [Any], list.count == names.count else { return nil }
    var out: [String: BatchAttr] = [:]
    for (name, item) in zip(names, list) {
      let cf = item as AnyObject
      if CFGetTypeID(cf) == AXValueGetTypeID() {
        let axVal = cf as! AXValue
        if AXValueGetType(axVal) == .axError {
          var code: AXError = .success
          AXValueGetValue(axVal, .axError, &code)
          out[name] = (code == .noValue || code == .attributeUnsupported) ? .absent : .error
          continue
        }
      }
      out[name] = .value(item)
    }
    return out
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
