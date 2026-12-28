// What has the keyboard in a window. The daemon asks right before anything is typed: a click, a Tab or the page itself may
// have moved the focus since the agent last read the window. It keeps text out of password fields, and puts the cursor where
// the typing goes.
import AppKit

struct WindowProbe {
  let blank: Bool
  let complete: Bool
  let documentKnown: Bool
  let cgTitle: String?
  let axTitle: String?
  let document: String?
  let parentDocument: String?
  let elements: [[String: Any]]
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

  private struct ResolvedWindow {
    let win: AXUIElement
    let parent: AXUIElement?
  }

  private static let axCacheLock = NSLock()
  private static var axCache: [UInt64: ResolvedWindow] = [:]

  private static func cacheKey(pid: pid_t, window: CGWindowID) -> UInt64 {
    (UInt64(UInt32(bitPattern: pid)) << 32) | UInt64(window)
  }

  private static let createWithRemoteToken = dlsym(
    UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementCreateWithRemoteToken"
  ).map {
    unsafeBitCast($0, to: (@convention(c) (CFData) -> Unmanaged<AXUIElement>?).self)
  }

  private static func probeOffSpaceWindow(pid: pid_t, window: CGWindowID) -> AXUIElement? {
    guard let make = createWithRemoteToken else { return nil }
    let deadline = CACurrentMediaTime() + 0.25
    let magic: Int32 = 0x636f_636f  // 'coco'
    for elementId: UInt64 in 0..<256 {
      if CACurrentMediaTime() >= deadline { return nil }
      var bytes = [UInt8](repeating: 0, count: 20)
      var p = pid
      var m = magic
      var id = elementId
      withUnsafeBytes(of: &p) { bytes.replaceSubrange(0..<4, with: $0) }
      withUnsafeBytes(of: &m) { bytes.replaceSubrange(8..<12, with: $0) }
      withUnsafeBytes(of: &id) { bytes.replaceSubrange(12..<20, with: $0) }
      let data = Data(bytes) as CFData
      guard let candidate = make(data)?.takeRetainedValue() else { continue }
      AXUIElementSetMessagingTimeout(candidate, 0.05)
      if candidate.value(kAXRoleAttribute) == kAXWindowRole, candidate.windowNumber == window {
        AXUIElementSetMessagingTimeout(candidate, 0.25)
        return candidate
      }
    }
    return nil
  }

  /// A window of an app, also one on another Space, of which the app's own list says nothing.
  static func window(_ window: CGWindowID, of pid: pid_t) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    return resolveAXWindow(pid: pid, window: window, app: app)?.win
  }

  private static func resolveAXWindow(pid: pid_t, window: CGWindowID, app: AXUIElement)
    -> ResolvedWindow?
  {
    let key = cacheKey(pid: pid, window: window)
    if let cached = axCacheLock.withLock({ axCache[key] }) {
      AXUIElementSetMessagingTimeout(cached.win, 0.25)
      if cached.win.windowNumber == window { return cached }
      axCacheLock.withLock { _ = axCache.removeValue(forKey: key) }
    }
    func cacheAndReturn(_ resolved: ResolvedWindow) -> ResolvedWindow {
      axCacheLock.withLock {
        if axCache.count >= 64 { axCache.removeAll(keepingCapacity: true) }
        axCache[key] = resolved
      }
      return resolved
    }
    func matches(_ el: AXUIElement) -> Bool {
      AXUIElementSetMessagingTimeout(el, 0.25)
      return el.windowNumber == window
    }

    func findParent(for sheet: AXUIElement, in windows: [AXUIElement]) -> AXUIElement? {
      if let p = sheet.element(kAXParentAttribute) {
        var cur: AXUIElement? = p
        for _ in 0..<8 {
          guard let node = cur else { break }
          AXUIElementSetMessagingTimeout(node, 0.25)
          if node.value(kAXRoleAttribute) == kAXWindowRole { return node }
          cur = node.element(kAXParentAttribute)
        }
      }
      for candidate in windows {
        AXUIElementSetMessagingTimeout(candidate, 0.25)
        var rawSheets: CFTypeRef?
        if AXUIElementCopyAttributeValue(candidate, "AXSheets" as CFString, &rawSheets) == .success,
          let rawList = rawSheets,
          let sheets = AXUIElement.elements(from: rawList),
          sheets.contains(where: { CFEqual($0, sheet) })
        {
          return candidate
        }
      }
      return nil
    }

    // Read AXWindows once so both direct lookup and attached AXSheets checks share it.
    var rawWindows: CFTypeRef?
    var axWindows: [AXUIElement] = []
    if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
      let rawList = rawWindows,
      let windows = AXUIElement.elements(from: rawList)
    {
      axWindows = windows
    }

    // Resolve any matched element while ensuring an AXSheet NEVER drops its parent window.
    func finalize(_ el: AXUIElement, knownParent: AXUIElement? = nil) -> ResolvedWindow? {
      AXUIElementSetMessagingTimeout(el, 0.25)
      guard let roleOpt = el.checkedString(kAXRoleAttribute) else { return nil }
      if roleOpt == kAXSheetRole {
        guard let parent = knownParent ?? findParent(for: el, in: axWindows) else { return nil }
        return cacheAndReturn(ResolvedWindow(win: el, parent: parent))
      }
      return cacheAndReturn(ResolvedWindow(win: el, parent: knownParent))
    }

    // 1. Attached AXSheets of known windows first so focused sheets always bind their parent window.
    for parent in axWindows {
      AXUIElementSetMessagingTimeout(parent, 0.25)
      var rawSheets: CFTypeRef?
      if AXUIElementCopyAttributeValue(parent, "AXSheets" as CFString, &rawSheets) == .success,
        let rawList = rawSheets,
        let sheets = AXUIElement.elements(from: rawList),
        let sheet = sheets.first(where: matches)
      {
        return finalize(sheet, knownParent: parent)
      }
    }

    // 2. Standard AXWindows list (fast path).
    if let win = axWindows.first(where: matches) {
      return finalize(win)
    }

    // 3. Direct single-window attributes (focused, main, focused element's window).
    for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
      if let win = app.element(attr), matches(win) {
        return finalize(win)
      }
    }
    if let focused = app.element(kAXFocusedUIElementAttribute),
      let win = focused.element(kAXWindowAttribute),
      matches(win)
    {
      return finalize(win)
    }

    // 4. App AXChildren (e.g. LibreOffice document windows omitted from AXWindows).
    var rawChildren: CFTypeRef?
    if AXUIElementCopyAttributeValue(app, kAXChildrenAttribute as CFString, &rawChildren)
      == .success,
      let rawList = rawChildren,
      let kids = AXUIElement.elements(from: rawList),
      let win = kids.first(where: matches)
    {
      return finalize(win)
    }

    // 5. Off-Space remote-token probe (windows on another macOS Space omitted from AXWindows).
    if let win = probeOffSpaceWindow(pid: pid, window: window) {
      return finalize(win)
    }
    return nil
  }

  private static let chromeAttrs = [
    kAXCloseButtonAttribute, kAXMinimizeButtonAttribute, kAXZoomButtonAttribute,
    "AXFullScreenButton", kAXToolbarButtonAttribute,
  ]
  private static let chromeButtons: Set<String> = [
    kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXFullScreenButtonSubrole,
    kAXZoomButtonSubrole, kAXToolbarButtonSubrole,
  ]
  private static let privacyRoles: Set<String> = [
    "AXTab", "AXTabItem", "AXPageTab", kAXRadioButtonRole, kAXTextAreaRole, kAXPopUpButtonRole,
    kAXMenuButtonRole,
  ]
  private static let childAttrNames = [
    kAXRoleAttribute, kAXSubroleAttribute, kAXChildrenAttribute, kAXTitleAttribute,
    kAXValueAttribute, kAXDescriptionAttribute, kAXDocumentAttribute,
  ]
  private static let walkAttrNames = [
    kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute,
    kAXIdentifierAttribute, kAXValueAttribute, kAXSelectedAttribute, kAXChildrenAttribute,
  ]

  private static func elementDict(role: String, attrs: [String: AXUIElement.BatchAttr])
    -> [String: Any]?
  {
    guard let titleOpt = attrs[kAXTitleAttribute]?.optionalString,
      let descOpt = attrs[kAXDescriptionAttribute]?.optionalString,
      let placeholderOpt = attrs[kAXPlaceholderValueAttribute]?.optionalString,
      let idOpt = attrs[kAXIdentifierAttribute]?.optionalString
    else { return nil }
    var entry: [String: Any] = ["role": role]
    let label = [titleOpt ?? nil, descOpt ?? nil, placeholderOpt ?? nil, idOpt ?? nil]
      .compactMap { $0 }
      .first { !$0.isEmpty }
    if let title = titleOpt, !title.isEmpty { entry["title"] = title }
    if let desc = descOpt, !desc.isEmpty { entry["description"] = desc }
    if let label { entry["label"] = label }
    if let valAttr = attrs[kAXValueAttribute] {
      switch valAttr {
      case .value(let raw):
        if let str = raw as? String {
          if !str.isEmpty {
            // For text areas, privateInside only checks `label !== value && label.length < 200`;
            // cap large document bodies so responses never exceed the 64 KiB socket line limit.
            entry["value"] =
              (role == kAXTextAreaRole && str.count > 256)
              ? String(str.prefix(256)) + "…"
              : str
          }
        } else if let num = raw as? NSNumber {
          entry["value"] = num.stringValue
        }
      case .absent: break
      case .error: return nil
      }
    }
    if let selAttr = attrs[kAXSelectedAttribute] {
      switch selAttr {
      case .value(let raw):
        if let b = raw as? Bool { entry["selected"] = b }
        else if let n = raw as? NSNumber { entry["selected"] = n.boolValue }
      case .absent: break
      case .error: return nil
      }
    }
    return entry
  }

  /// What a window says is open in it, empty if nothing, and nil if it can't be asked: with every picture, an app that is busy
  /// is not waited for long, and a window that no check has found yet is not searched for.
  static func document(pid: pid_t, window: CGWindowID) -> String? {
    let key = cacheKey(pid: pid, window: window)
    guard let found = axCacheLock.withLock({ axCache[key]?.win }) else { return nil }
    AXUIElementSetMessagingTimeout(found, 0.05)
    guard found.windowNumber == window else { return nil }
    return found.checkedString(kAXDocumentAttribute).map { $0 ?? "" }
  }

  /// A live check of a window's title, document, whether it exposes no non-chrome AX controls,
  /// and (when `inspect` is true) a bounded live walk of privacy-relevant controls for TypeScript's `privateIn()`.
  /// Any AX ambiguity fails closed (`blank: false, complete: false`) so the daemon falls back to a full driver read.
  static func windowState(
    pid: pid_t, window: CGWindowID, inspect: Bool = false, skipTableCells: Bool = false
  ) -> WindowProbe {
    let empty = WindowProbe(
      blank: false, complete: false, documentKnown: false, cgTitle: nil, axTitle: nil,
      document: nil, parentDocument: nil, elements: [])
    // Also of a minimized one, in which an agent may be at work.
    guard let info = SkyLight.info(of: window), info[kCGWindowOwnerPID as String] as? pid_t == pid else {
      return empty
    }
    let cgTitle = info[kCGWindowName as String] as? String
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    guard let resolved = resolveAXWindow(pid: pid, window: window, app: app) else {
      return WindowProbe(
        blank: false, complete: false, documentKnown: false, cgTitle: cgTitle, axTitle: nil,
        document: nil, parentDocument: nil, elements: [])
    }
    let win = resolved.win
    AXUIElementSetMessagingTimeout(win, 0.25)
    var parentDocumentOpt: String?? = .some(nil)
    if let parent = resolved.parent {
      AXUIElementSetMessagingTimeout(parent, 0.25)
      parentDocumentOpt = parent.checkedString(kAXDocumentAttribute)
    }
    let parentDocument = parentDocumentOpt ?? nil
    guard
      let winAttrs = win.batchAttributes(
        [kAXRoleAttribute, kAXTitleAttribute, kAXDocumentAttribute, kAXChildrenAttribute, "AXSheets"]
          + chromeAttrs)
    else {
      return WindowProbe(
        blank: false, complete: false, documentKnown: false, cgTitle: cgTitle, axTitle: nil,
        document: nil, parentDocument: parentDocument, elements: [])
    }
    let winRoleOpt = winAttrs[kAXRoleAttribute]?.optionalString
    let axTitleOpt = winAttrs[kAXTitleAttribute]?.optionalString
    let documentOpt = winAttrs[kAXDocumentAttribute]?.optionalString
    let axTitle = axTitleOpt ?? nil
    let document = documentOpt ?? nil
    let isSheet = resolved.parent != nil || (winRoleOpt ?? nil) == kAXSheetRole
    // Never mark a sheet's document as known unless its parent window was resolved and checked.
    let documentKnown =
      documentOpt != nil && parentDocumentOpt != nil && (!isSheet || resolved.parent != nil)
    let sheets = winAttrs["AXSheets"]?.optionalChildren
    func partial(_ elements: [[String: Any]] = []) -> WindowProbe {
      WindowProbe(
        blank: false, complete: false, documentKnown: documentKnown, cgTitle: cgTitle,
        axTitle: axTitle, document: document, parentDocument: parentDocument, elements: elements)
    }
    // Attached sheets always fall through to full privacy inspection (never blank/complete fast-path).
    guard
      !isSheet,
      winRoleOpt != nil,
      axTitleOpt != nil,
      documentOpt != nil,
      let sheets, sheets.isEmpty,
      let children = winAttrs[kAXChildrenAttribute]?.optionalChildren
    else {
      return partial()
    }
    let chromeElements: [AXUIElement] = chromeAttrs.compactMap { winAttrs[$0]?.optionalElement }
    let knownTitles = Set([axTitle, cgTitle].compactMap { $0 }.filter { !$0.isEmpty })

    // Fast blank-window proof (Blender, Krita canvas, etc.).
    if children.count <= 16 {
      var isBlank = true
      for child in children {
        if chromeElements.contains(where: { CFEqual($0, child) }) { continue }
        AXUIElementSetMessagingTimeout(child, 0.25)
        guard let attrs = child.batchAttributes(childAttrNames),
          let roleOpt = attrs[kAXRoleAttribute]?.optionalString,
          let role = roleOpt
        else {
          isBlank = false
          break
        }
        if role == kAXButtonRole {
          guard let subOpt = attrs[kAXSubroleAttribute]?.optionalString,
            let sub = subOpt,
            chromeButtons.contains(sub)
          else {
            isBlank = false
            break
          }
          continue
        }
        guard let grand = attrs[kAXChildrenAttribute]?.optionalChildren, grand.isEmpty else {
          isBlank = false
          break
        }
        if role == kAXStaticTextRole {
          guard let valOpt = attrs[kAXValueAttribute]?.optionalString,
            let lblOpt = attrs[kAXTitleAttribute]?.optionalString,
            let descOpt = attrs[kAXDescriptionAttribute]?.optionalString
          else {
            isBlank = false
            break
          }
          let val = valOpt ?? ""
          let lbl = lblOpt ?? ""
          let desc = descOpt ?? ""
          guard val.isEmpty || knownTitles.contains(val),
            lbl.isEmpty || knownTitles.contains(lbl),
            desc.isEmpty || knownTitles.contains(desc)
          else {
            isBlank = false
            break
          }
        } else if role == kAXGroupRole || role == kAXUnknownRole {
          var clean = true
          for attr in [
            kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXDocumentAttribute,
          ] {
            guard let valOpt = attrs[attr]?.optionalString, (valOpt ?? "").isEmpty else {
              clean = false
              break
            }
          }
          if !clean {
            isBlank = false
            break
          }
        } else {
          isBlank = false
          break
        }
      }
      if isBlank {
        return WindowProbe(
          blank: true, complete: true, documentKnown: documentKnown, cgTitle: cgTitle,
          axTitle: axTitle, document: document, parentDocument: parentDocument, elements: [])
      }
    }

    guard inspect else { return partial() }

    // Bounded live structured-window evidence walk for TypeScript's `privateIn()`.
    var collected: [[String: Any]] = []
    var focusedRaw: CFTypeRef?
    let focusErr = AXUIElementCopyAttributeValue(
      app, kAXFocusedUIElementAttribute as CFString, &focusedRaw)
    if focusErr == .success, let focused = AXUIElement.from(focusedRaw) {
      if focused.fileDialog != nil { return partial() }
      AXUIElementSetMessagingTimeout(focused, 0.15)
      guard let fAttrs = focused.batchAttributes([kAXWindowAttribute] + walkAttrNames),
        let fRole = fAttrs[kAXRoleAttribute]?.optionalString ?? nil
      else { return partial() }
      var inThisWindow = true
      if let fWinAttr = fAttrs[kAXWindowAttribute] {
        switch fWinAttr {
        case .error:
          return partial()
        case .absent:
          inThisWindow = true
        case .value:
          guard let fWin = fWinAttr.optionalElement?.windowNumber else { return partial() }
          inThisWindow = (fWin == window)
        }
      }
      if inThisWindow {
        if fRole == "AXWebArea" || fRole == kAXSheetRole || fRole == "AXDrawer" {
          return partial()
        }
        if privacyRoles.contains(fRole) {
          guard let entry = elementDict(role: fRole, attrs: fAttrs) else { return partial() }
          collected.append(entry)
        }
      }
    } else if focusErr != .noValue && focusErr != .attributeUnsupported {
      return partial()
    }

    var queue: [AXUIElement] = children.filter { child in
      !chromeElements.contains(where: { CFEqual($0, child) })
    }
    var head = 0
    var visited = 0
    let maxNodes = 256
    let deadline = CACurrentMediaTime() + 0.06
    while head < queue.count {
      if visited >= maxNodes || CACurrentMediaTime() >= deadline {
        return partial(collected)
      }
      let node = queue[head]
      head += 1
      visited += 1
      AXUIElementSetMessagingTimeout(node, 0.15)
      guard let attrs = node.batchAttributes(walkAttrNames),
        let role = attrs[kAXRoleAttribute]?.optionalString ?? nil
      else { return partial(collected) }
      if role == "AXWebArea" || role == kAXSheetRole || role == "AXDrawer" {
        return partial(collected)
      }
      if privacyRoles.contains(role) {
        guard let entry = elementDict(role: role, attrs: attrs) else {
          return partial(collected)
        }
        collected.append(entry)
      }
      if skipTableCells && role == kAXTableRole { continue }
      guard let kids = attrs[kAXChildrenAttribute]?.optionalChildren else {
        return partial(collected)
      }
      if !kids.isEmpty { queue.append(contentsOf: kids) }
    }
    return WindowProbe(
      blank: false, complete: true, documentKnown: documentKnown, cgTitle: cgTitle,
      axTitle: axTitle, document: document, parentDocument: parentDocument, elements: collected)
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
    // nothing on the sheet, not even its cells, and then nobody can tell. Unreadable sibling geometry also fails safe.
    guard let onSheet: [AXUIElement] = table.element(kAXParentAttribute)?.value(kAXChildrenAttribute)
    else { return nil }
    var there: [AXUIElement] = []
    for sibling in onSheet {
      guard let frame = sibling.frame else { return nil }
      if frame.contains(place) { there.append(sibling) }
    }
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
      if CFGetTypeID(cf) == CFNullGetTypeID() {
        out[name] = .absent
        continue
      }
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

  /// Of a cell, as LibreOffice shows its sheets: a text field right in the table whose title or description is its address.
  /// Requires proven non-web ancestry up to the window/application so a web page cannot pass.
  var cellAddress: String? {
    let attrs = batchAttributes([
      kAXRoleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXParentAttribute,
    ])
    let role = (attrs?[kAXRoleAttribute]?.optionalString ?? nil) ?? value(kAXRoleAttribute)
    guard role == kAXTextFieldRole else { return nil }
    let candidates = [
      (attrs?[kAXTitleAttribute]?.optionalString ?? nil) ?? value(kAXTitleAttribute),
      (attrs?[kAXDescriptionAttribute]?.optionalString ?? nil) ?? value(kAXDescriptionAttribute),
    ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
    guard
      let address = candidates.first(where: {
        $0.range(of: "^[A-Z]{1,3}[1-9][0-9]{0,6}$", options: .regularExpression) != nil
      }),
      let table = attrs?[kAXParentAttribute]?.optionalElement ?? element(kAXParentAttribute),
      table.value(kAXRoleAttribute) == kAXTableRole
    else { return nil }
    var current: AXUIElement? = table
    for _ in 0..<50 {
      guard let node = current else { return nil }
      guard let nodeRole: String = node.value(kAXRoleAttribute) else { return nil }
      if nodeRole == "AXWebArea" { return nil }
      if nodeRole == kAXWindowRole || nodeRole == kAXApplicationRole { return address }
      current = node.element(kAXParentAttribute)
    }
    return nil
  }

  var frame: CGRect? {
    var value: CFTypeRef?
    AXUIElementCopyAttributeValue(self, "AXFrame" as CFString, &value)
    return CGRect(value)
  }

  /// Some password fields are ordinary text fields with a telling name. Matches `src/passwords.ts` across all 9 languages.
  var isNamedAsSecret: Bool {
    let attrs = batchAttributes([
      kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute,
      kAXIdentifierAttribute, kAXTitleUIElementAttribute,
    ])
    let titleEl =
      attrs?[kAXTitleUIElementAttribute]?.optionalElement ?? element(kAXTitleUIElementAttribute)
    let titleAttrs = titleEl?.batchAttributes([kAXValueAttribute, kAXTitleAttribute])
    let rawNames: [String?] = [
      (attrs?[kAXTitleAttribute]?.optionalString ?? nil) ?? value(kAXTitleAttribute),
      (attrs?[kAXDescriptionAttribute]?.optionalString ?? nil) ?? value(kAXDescriptionAttribute),
      (attrs?[kAXPlaceholderValueAttribute]?.optionalString ?? nil)
        ?? value(kAXPlaceholderValueAttribute),
      (attrs?[kAXHelpAttribute]?.optionalString ?? nil) ?? value(kAXHelpAttribute),
      (attrs?[kAXIdentifierAttribute]?.optionalString ?? nil) ?? value(kAXIdentifierAttribute),
      (titleAttrs?[kAXValueAttribute]?.optionalString ?? nil) ?? titleEl?.value(kAXValueAttribute),
      (titleAttrs?[kAXTitleAttribute]?.optionalString ?? nil) ?? titleEl?.value(kAXTitleAttribute),
    ]
    let secret =
      #"(?i)(?:\b(?:password|passcode|passphrase|pin|mot de passe|passwort|contrase[nñ]a|senha)\b|パスワード|密码|비밀번호)"#
    return rawNames.contains { raw in
      guard let raw, !raw.isEmpty else { return false }
      let normalized = raw.replacingOccurrences(
        of: "[_-]+", with: " ", options: .regularExpression)
      return normalized.range(of: secret, options: .regularExpression) != nil
    }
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
