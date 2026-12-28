// Keeps the keyboard with the user. An app that an agent works in may put itself in front, most of all when it opens a window,
// and what the user types would go on there. It goes back behind the user's app at once. The user can still get to it: by a
// click, the app switcher, another Space or Spotlight. An app also takes the keyboard for a menu that it opens in the back.
// Without it the menu closes, so what the user types makes a detour then (KeyDetour.swift).
import AppKit
import Carbon.HIToolbox

@MainActor final class FrontGuard {
  static let shared = FrontGuard()

  /// Some apps have no identifier of their own.
  struct App: Decodable, Equatable {
    let id: String
    let pid: pid_t?

    func isSame(as app: NSRunningApplication) -> Bool {
      app.processIdentifier == pid || app.bundleIdentifier == id
    }
  }

  /// How long an app that was asked for may take to come, after the click or the key that did so.
  private static let choiceTime = 1.0
  /// How long a clicked window of a kept app is protected from background focus theft and driver send-back.
  private static let protectTime = 2.2
  /// How long a freshly clicked window counts as the pending front before macOS finishes activating it.
  private static let pendingTime = 0.6
  /// macOS does not say when an app takes the user's keys, so this asks. It costs 0.03 ms.
  private static let keyCheck = 0.01
  /// Whose panel Spotlight is, by version of macOS.
  private static let spotlight = ["com.apple.Spotlight", "com.apple.campo"]
  /// System chrome or launchers whose clicks may activate another app.
  private static let launchers = [
    "com.apple.dock", "com.apple.finder", "com.apple.Spotlight", "com.apple.campo",
    "com.apple.controlcenter", "com.apple.WindowManager", "com.apple.SystemUIServer",
  ]
  /// Serial queue so `chosen` and `left` notifications always arrive in order.
  private static let notifyQueue = DispatchQueue(
    label: "dev.tavix.vixi.frontguard.notify", qos: .userInteractive)
  /// Window titlebar buttons whose click must not activate or pull a background window forward.
  private nonisolated static let windowButtons: Set<String> = [
    "AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton",
  ]

  private struct Entry {
    let id: UUID
    let app: App
    let onChosen: @Sendable (pid_t, CGWindowID) -> Void
    let onLeft: @Sendable (pid_t) -> Void
  }

  private struct UserChoice {
    let id: UInt64
    let pid: pid_t
    let window: CGWindowID
    let previousPid: pid_t?
    let at: Date
    let cgPoint: CGPoint?
    var pendingUntil: Date
    var activated: Bool = false
    var notified: Bool = false
    var repairs: Int = 0
  }

  private var kept: [Entry] = []
  private var lifts = 0
  /// The app the user is in, and its content window (remembered across Space changes so push-back returns there).
  private var users: NSRunningApplication?
  private var usersWindow: CGWindowID?
  /// When FrontGuard last pushed a kept app back behind the user's app (to avoid treating an agent-induced Space switch as user choice).
  private var pushedBackAt = Date.distantPast
  private var choseAt = Date.distantPast
  /// The specific app the user clicked, or nil when a shortcut/Dock/Finder click may activate any app.
  private var chosePid: pid_t?
  /// When the user clicked a launcher (Dock/Finder/WindowManager) or dismissed the Cmd+Tab app switcher.
  private var explicitSwitchAt = Date.distantPast
  /// Whether a system app/window/space switch key (Cmd+Tab, Cmd+`, Cmd+Space, Ctrl+Arrow/Space) was pressed while modifiers were held.
  private var sawSwitchKey = false
  /// The most recent mouse-down seen by the event tap, so directClick never mistakes a drag-under popup for a click.
  private var lastTapMouseDown: (at: Date, pid: pid_t?)?
  /// A kept app the user just clicked away from: refuse stale bring_to_front bounces back to it.
  private var leftApp: (pid: pid_t, until: Date)?
  /// When the user last clicked on something that is not the app they are in, and which pid they clicked (nil for menu bar/launchers).
  private var clickedAt = Date.distantPast
  private var clickedPid: pid_t?
  /// Whether the current menu taker was confirmed to be opened by a direct user click on that app (or its host app).
  private var confirmedUserMenu = false
  /// A window of a kept app that the user just clicked or switched to.
  private var userChoice: UserChoice?
  private var choiceSeq: UInt64 = 0
  /// The process that has their keys for a menu, and whether that is an agent's.
  private var taker: pid_t?
  private var isAgentsMenu = false
  private var detour: KeyDetour?
  private var held: NSEvent.ModifierFlags = []
  private var observers: [NSObjectProtocol] = []
  private var tapPort: CFMachPort?
  private var tapSource: CFRunLoopSource?
  private var monitor: Any?
  private var timer: Timer?

  func keep(
    _ app: App,
    onChosen: @escaping @Sendable (pid_t, CGWindowID) -> Void = { _, _ in },
    onLeft: @escaping @Sendable (pid_t) -> Void = { _ in }
  ) -> UUID {
    if kept.isEmpty { start() }
    let id = UUID()
    kept.append(Entry(id: id, app: app, onChosen: onChosen, onLeft: onLeft))
    return id
  }

  /// Returns the processes that nobody keeps back any more.
  func release(_ id: UUID) -> [pid_t] {
    guard let index = kept.firstIndex(where: { $0.id == id }) else { return [] }
    let app = kept.remove(at: index).app
    if kept.isEmpty { stop() }
    // The same app may be kept by its process as well as by its name.
    return NSWorkspace.shared.runningApplications.filter { one in
      app.isSame(as: one) && !kept.contains { $0.app.isSame(as: one) }
    }.map(\.processIdentifier)
  }

  /// Whether an agent works in an app.
  nonisolated static func keeps(_ pid: pid_t) -> Bool {
    onMain { shared.keeps(pid) }
  }

  /// The window the user just clicked in a kept app, before macOS finishes activating it (or while guarding it).
  nonisolated static func pendingFront() -> (pid: pid_t, window: CGWindowID)? {
    onMain { shared.pendingFrontWindow() }
  }

  /// Whether the user just clicked another window of `pid`.
  nonisolated static func isChoosingOtherWindow(of pid: pid_t, not window: CGWindowID) -> Bool {
    onMain { shared.choosingOtherWindow(of: pid, not: window) }
  }

  private func keeps(_ pid: pid_t) -> Bool {
    guard let app = NSRunningApplication(processIdentifier: pid) else { return false }
    return kept.contains { $0.app.isSame(as: app) }
  }

  private func pendingFrontWindow() -> (pid: pid_t, window: CGWindowID)? {
    guard lifts == 0, let choice = userChoice,
      Date() < choice.pendingUntil,
      SkyLight.owner(of: choice.window) == choice.pid
    else { return nil }
    return (choice.pid, choice.window)
  }

  private func choosingOtherWindow(of pid: pid_t, not window: CGWindowID) -> Bool {
    guard lifts == 0, let choice = userChoice,
      choice.pid == pid, choice.window != window,
      -choice.at.timeIntervalSinceNow < Self.choiceTime,
      SkyLight.owner(of: choice.window) == pid
    else { return false }
    return true
  }

  /// For a step that needs the front: until it is over, any app may have it.
  func lift() {
    lifts += 1
    userChoice = nil
    leftApp = nil
  }

  /// With `staying` the app that came is meant to stay. macOS may say only later that it has come.
  func endLift(staying: Bool) {
    lifts = max(0, lifts - 1)
    userChoice = nil
    leftApp = nil
    if staying {
      choseAt = Date()
      chosePid = nil
    } else {
      // Returning from a foreground burst may switch Space back; do not treat that Space change as user choice.
      pushedBackAt = Date()
    }
    if let front = NSWorkspace.shared.frontmostApplication,
      staying || !kept.contains(where: { $0.app.isSame(as: front) })
    {
      users = front
      usersWindow = SkyLight.topWindow(of: front.processIdentifier)
    }
  }

  private func start() {
    let workspace = NSWorkspace.shared
    users = workspace.frontmostApplication
    usersWindow = users.flatMap { SkyLight.topWindow(of: $0.processIdentifier) }
    let observe = { (name: Notification.Name, then: @escaping @MainActor (Notification) -> Void) in
      workspace.notificationCenter.addObserver(forName: name, object: nil, queue: .main) { note in
        MainActor.assumeIsolated { then(note) }
      }
    }
    observers = [
      observe(NSWorkspace.didActivateApplicationNotification) { [unowned self] note in
        let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
        app.map(cameToFront)
      },
      observe(NSWorkspace.activeSpaceDidChangeNotification) { [unowned self] _ in
        let userGesture = hadUserSpaceGesture()
        // Always ignore Space changes during a foreground lift; otherwise only grant a wildcard switch exemption
        // when there is evidence of a user Space-switch gesture (trackpad swipe, switch shortcut, or launcher click).
        if lifts > 0 || (!userGesture && (-pushedBackAt.timeIntervalSinceNow < Self.choiceTime || !kept.isEmpty)) {
          return
        }
        if let old = userChoice { notifyLeft(old.pid) }
        userChoice = nil
        leftApp = nil
        choseAt = Date()
        chosePid = nil
        if let front = NSWorkspace.shared.frontmostApplication,
          !kept.contains(where: { $0.app.isSame(as: front) })
        {
          let sameApp = users?.processIdentifier == front.processIdentifier
          users = front
          if let top = SkyLight.topWindow(of: front.processIdentifier) {
            usersWindow = top
          } else if !sameApp {
            usersWindow = nil
          }
        }
      },
    ]
    startInputWatch()
    KeyDetour.learnShortcuts()
    timer = .scheduledTimer(withTimeInterval: Self.keyCheck, repeats: true) { [unowned self] _ in
      MainActor.assumeIsolated { keepKeys() }
    }
  }

  /// Passive session event tap sees clicks and switch shortcuts before macOS activates the target app; falls back to NSEvent monitor.
  private func startInputWatch() {
    let mask: [CGEventType] = [.leftMouseDown, .rightMouseDown, .flagsChanged, .keyDown]
    let port = CGEvent.tapCreate(
      tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
      eventsOfInterest: mask.reduce(0) { $0 | 1 << $1.rawValue },
      callback: { _, type, event, info in
        MainActor.assumeIsolated {
          Unmanaged<FrontGuard>.fromOpaque(info!).takeUnretainedValue().sawTap(type, event)
        }
        return Unmanaged.passUnretained(event)
      },
      userInfo: Unmanaged.passUnretained(self).toOpaque())
    if let port {
      let source = CFMachPortCreateRunLoopSource(nil, port, 0)
      tapPort = port
      tapSource = source
      CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
      return
    }
    // Fallback when a tap cannot be created (e.g. before Accessibility is granted).
    monitor = NSEvent.addGlobalMonitorForEvents(
      matching: [.leftMouseDown, .rightMouseDown, .flagsChanged]
    ) { [unowned self] event in
      MainActor.assumeIsolated { saw(event) }
    }
  }

  private func stop() {
    observers.forEach(NSWorkspace.shared.notificationCenter.removeObserver)
    observers = []
    if let port = tapPort {
      CGEvent.tapEnable(tap: port, enable: false)
      if let source = tapSource {
        CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
        tapSource = nil
      }
      CFMachPortInvalidate(port)
      tapPort = nil
    }
    monitor.map(NSEvent.removeMonitor)
    monitor = nil
    timer?.invalidate()
    timer = nil
    detour?.end()
    detour = nil
    taker = nil
    isAgentsMenu = false
    confirmedUserMenu = false
    userChoice = nil
    choseAt = Date.distantPast
    chosePid = nil
    explicitSwitchAt = Date.distantPast
    pushedBackAt = Date.distantPast
    usersWindow = nil
    sawSwitchKey = false
    lastTapMouseDown = nil
    leftApp = nil
    clickedAt = Date.distantPast
    clickedPid = nil
    held = []
  }

  /// Sends the user's keys on to their app while a menu has them that an agent opened. One that the user opened may have them.
  private func keepKeys() {
    let now = SkyLight.keyTaker
    if now != taker {
      taker = now
      let responsible = now.flatMap { Self.responsible?($0) }
      let matchesTaker = clickedPid != nil && (clickedPid == now || clickedPid == responsible)
      let recentClick = -clickedAt.timeIntervalSinceNow <= Self.choiceTime
      confirmedUserMenu = recentClick && matchesTaker
      let userClickedTaker = recentClick && (clickedPid == nil || matchesTaker)
      isAgentsMenu = now.map(isAgents) == true && !userClickedTaker
    } else if let now, !isAgentsMenu, !confirmedUserMenu, isAgents(now),
      -clickedAt.timeIntervalSinceNow > Self.choiceTime
    {
      // Re-evaluate once a temporary wildcard click exemption expires so an agent menu is never exempt indefinitely.
      isAgentsMenu = true
    }
    if let taker, isAgentsMenu, lifts == 0 {
      if detour == nil || detour?.isDone == true || detour?.owner != taker {
        detour?.end()
        detour = KeyDetour(from: taker) { [unowned self] in users?.processIdentifier }
      }
    } else {
      detour?.end()
      detour = nil
    }
  }

  /// Whether a process is an app that an agent works in, or shows something for one that the user is not in: the menus in an
  /// Open or Save dialog are those of another process.
  private func isAgents(_ pid: pid_t) -> Bool {
    if keeps(pid) { return true }
    guard let app = Self.responsible?(pid), app != users?.processIdentifier else { return false }
    return keeps(app)
  }

  /// The app that a process works for.
  private static let responsible = dlsym(
    UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid"
  ).map { unsafeBitCast($0, to: (@convention(c) (pid_t) -> pid_t).self) }

  private func notifyChosen(_ choice: UserChoice, force: Bool = false) {
    guard !choice.notified || force else { return }
    if var current = userChoice, current.id == choice.id {
      current.notified = true
      userChoice = current
    }
    guard let app = NSRunningApplication(processIdentifier: choice.pid),
      let entry = kept.first(where: { $0.app.isSame(as: app) })
    else { return }
    let notify = entry.onChosen
    let pid = choice.pid
    let window = choice.window
    Self.notifyQueue.async {
      notify(pid, window)
    }
  }

  private func notifyLeft(_ pid: pid_t) {
    guard let app = NSRunningApplication(processIdentifier: pid),
      let entry = kept.first(where: { $0.app.isSame(as: app) })
    else { return }
    let notify = entry.onLeft
    Self.notifyQueue.async {
      notify(pid)
    }
  }

  private func scheduleKeyRepair(_ choice: UserChoice) {
    let id = choice.id
    let pid = choice.pid
    let window = choice.window
    for delay in [0.0, 0.08, 0.22] {
      after(delay) { [self] in
        guard lifts == 0, userChoice?.id == id else { return }
        DispatchQueue.global(qos: .userInteractive).async {
          KeyWindow.repairFocusedWindow(in: pid, to: window)
        }
      }
    }
  }

  /// Fallback if cua-driver reverted a click in 3-5 ms before AppKit delivered didActivateApplicationNotification.
  private func scheduleActivationCheck(_ choice: UserChoice) {
    let id = choice.id
    let cgPoint = choice.cgPoint
    for delay in [0.12, 0.30] {
      after(delay) { [self] in
        guard lifts == 0, let current = userChoice, current.id == id,
          !current.activated, current.repairs == 0,
          let prev = current.previousPid,
          (NSEvent.pressedMouseButtons & 1) == 0,
          NSWorkspace.shared.frontmostApplication?.processIdentifier == prev,
          isOnScreen(current.window, owner: current.pid)
        else { return }
        let targetPid = current.pid
        let targetWindow = current.window
        DispatchQueue.global(qos: .userInteractive).async { [weak self] in
          // Never pull a background window forward if the user clicked its close/minimize/zoom button.
          if let cgPoint, Self.isWindowButton(pid: targetPid, at: cgPoint) { return }
          let shouldRepair: Bool = onMain {
            guard let self, self.lifts == 0, var c = self.userChoice, c.id == id,
              !c.activated, c.repairs == 0,
              (NSEvent.pressedMouseButtons & 1) == 0,
              NSWorkspace.shared.frontmostApplication?.processIdentifier == prev
            else { return false }
            c.repairs += 1
            c.pendingUntil = Date().addingTimeInterval(Self.pendingTime)
            self.userChoice = c
            if let keptApp = NSRunningApplication(processIdentifier: c.pid) {
              self.users = keptApp
              self.usersWindow = c.window
            }
            self.notifyChosen(c, force: true)
            self.scheduleKeyRepair(c)
            return true
          }
          guard shouldRepair else { return }
          KeyWindow.bringForward(targetPid, targetWindow)
        }
      }
    }
  }

  private nonisolated static func isWindowButton(pid: pid_t, at cgPoint: CGPoint) -> Bool {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.1)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(app, Float(cgPoint.x), Float(cgPoint.y), &hit) == .success,
      let hit
    else { return false }
    let subrole: String? = hit.value(kAXSubroleAttribute)
    return subrole.map { windowButtons.contains($0) } ?? false
  }

  private func isOnScreen(_ window: CGWindowID, owner pid: pid_t) -> Bool {
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
    return all.contains {
      $0[kCGWindowNumber as String] as? CGWindowID == window
        && $0[kCGWindowOwnerPID as String] as? pid_t == pid
    }
  }

  private func cameToFront(_ app: NSRunningApplication) {
    let pid = app.processIdentifier
    let now = Date()
    let justLeft = leftApp.map { $0.pid == pid && now < $0.until } ?? false
    // Fallback if macOS delivered activation on the same turn before the tap callback ran.
    let directClick: (pid: pid_t, window: CGWindowID, layer: Int, bounds: CGRect?)? = {
      guard lifts == 0, keeps(pid), !justLeft else { return nil }
      let buttonDown = (NSEvent.pressedMouseButtons & 1) != 0
      // If our event tap already saw this mouse-down and it hit another app (including a long drag-select), ignore it.
      if let tap = lastTapMouseDown, tap.pid != pid,
        buttonDown || -tap.at.timeIntervalSinceNow < 0.30
      {
        return nil
      }
      let recent = buttonDown
        || CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .leftMouseDown) < 0.25
      guard recent, let hit = windowInfo(at: NSEvent.mouseLocation), hit.pid == pid, hit.layer == 0
      else { return nil }
      return hit
    }()
    if let directClick, userChoice?.pid != pid {
      let prev = users?.processIdentifier
      choseAt = now
      chosePid = pid
      leftApp = nil
      clickedAt = now
      clickedPid = pid
      choiceSeq += 1
      userChoice = UserChoice(
        id: choiceSeq, pid: pid, window: directClick.window,
        previousPid: prev == pid ? nil : prev, at: now, cgPoint: nil,
        pendingUntil: now.addingTimeInterval(Self.pendingTime))
    }

    // If the driver's own send-back guard reverted a user-chosen kept app back to the previous app, restore it.
    if lifts == 0, var choice = userChoice,
      choice.previousPid == pid,
      -choice.at.timeIntervalSinceNow < Self.protectTime,
      choice.repairs < 3,
      isOnScreen(choice.window, owner: choice.pid)
    {
      choice.repairs += 1
      choice.pendingUntil = now.addingTimeInterval(Self.pendingTime)
      userChoice = choice
      if let keptApp = NSRunningApplication(processIdentifier: choice.pid) {
        users = keptApp
        usersWindow = choice.window
      }
      notifyChosen(choice, force: true)
      let choiceId = choice.id
      let targetPid = choice.pid
      let targetWindow = choice.window
      DispatchQueue.global(qos: .userInteractive).async { [weak self] in
        guard onMain({ self?.userChoice?.id == choiceId }) else { return }
        KeyWindow.bringForward(targetPid, targetWindow)
      }
      scheduleKeyRepair(choice)
      return
    }

    // Only treat held modifiers as a switch when a switch key (Cmd+Tab/Cmd+`/Cmd+Space/Ctrl+Arrow) or the switcher was seen.
    let switchKeyDown =
      held.contains(.command)
      && (CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(kVK_Tab))
        || CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(kVK_ANSI_Grave))
        || CGEventSource.keyState(.combinedSessionState, key: CGKeyCode(kVK_Space)))
    let wasExplicitSwitch =
      -explicitSwitchAt.timeIntervalSinceNow < Self.choiceTime || isSpotlightOpen
    let hadSwitchHeld = !held.isEmpty && (sawSwitchKey || switchKeyDown || isAppSwitcherOpen)
    let choseThisApp =
      !justLeft && -choseAt.timeIntervalSinceNow < Self.choiceTime
      && (chosePid == nil || chosePid == pid)
    let isChosen = hadSwitchHeld || choseThisApp || isSpotlightOpen || directClick != nil
    if isChosen {
      held = []
      sawSwitchKey = false
    }
    guard let users, users != app, !users.isTerminated, !isChosen, lifts == 0,
      kept.contains(where: { $0.app.isSame(as: app) })
    else {
      let prevPid = self.users?.processIdentifier
      self.users = app
      if lifts == 0, kept.contains(where: { $0.app.isSame(as: app) }) {
        if var choice = userChoice, choice.pid == pid {
          choice.activated = true
          userChoice = choice
          usersWindow = choice.window
          notifyChosen(choice)
          scheduleKeyRepair(choice)
        } else if wasExplicitSwitch || hadSwitchHeld || directClick != nil,
          let top = SkyLight.topWindow(of: pid)
        {
          // Only promote to UserChoice + disarm driver when there is positive evidence of an intentional switch
          // (direct click, Dock/launcher click, Cmd+Tab / Cmd+` / Cmd+Space, or Spotlight), not a bare Cmd+C/V.
          choiceSeq += 1
          let choice = UserChoice(
            id: choiceSeq, pid: pid, window: top,
            previousPid: prevPid == pid ? nil : prevPid, at: now, cgPoint: nil,
            pendingUntil: now.addingTimeInterval(Self.pendingTime), activated: true)
          userChoice = choice
          usersWindow = top
          notifyChosen(choice)
          scheduleKeyRepair(choice)
        } else {
          if let top = SkyLight.topWindow(of: pid) {
            usersWindow = top
          } else if prevPid != pid {
            usersWindow = nil
          }
        }
      } else {
        if let top = SkyLight.topWindow(of: pid) {
          usersWindow = top
        } else if prevPid != pid {
          usersWindow = nil
        }
        if lifts == 0, isChosen, userChoice == nil, let prevPid, prevPid != pid, keeps(prevPid) {
          // The user switched away from a kept app (e.g. via Cmd+Tab to App B): consume the wildcard switch window
          // and block stale driver bring_to_front bounces back to `prevPid`.
          choseAt = Date.distantPast
          chosePid = nil
          explicitSwitchAt = Date.distantPast
          leftApp = (pid: prevPid, until: now.addingTimeInterval(Self.protectTime))
          notifyLeft(prevPid)
        }
      }
      return
    }
    // Keep synchronous AX IPC off the main thread so CGEventTaps never stall or time out,
    // and revalidate choice generation + lifts before acting so a newer user choice is never undone.
    pushedBackAt = now
    let targetPid = users.processIdentifier
    let fallbackWindow = usersWindow.flatMap {
      SkyLight.owner(of: $0) == targetPid ? $0 : nil
    }
    let gen = choiceSeq
    DispatchQueue.global(qos: .userInteractive).async { [weak self] in
      let stillValid: Bool = onMain {
        guard let self else { return false }
        return self.lifts == 0 && self.choiceSeq == gen && self.users?.processIdentifier == targetPid
      }
      guard stillValid else { return }
      KeyWindow.bringForward(targetPid, nil, fallback: fallbackWindow)
    }
  }

  private func sawTap(_ type: CGEventType, _ event: CGEvent) {
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
      tapPort.map { CGEvent.tapEnable(tap: $0, enable: true) }
      return
    }
    let sender = pid_t(event.getIntegerValueField(.eventSourceUnixProcessID))
    if sender != 0 && (sender == driver.processIdentifier || sender == getpid()) { return }
    if type == .keyDown {
      let code = Int(event.getIntegerValueField(.keyboardEventKeycode))
      // Check keycode strictly for system app/window/space switch shortcuts; keep and record no keystrokes.
      let isSwitchKey =
        (event.flags.contains(.maskCommand)
          && (code == kVK_Tab || code == kVK_ANSI_Grave || code == kVK_Space))
        || (event.flags.contains(.maskControl)
          && (code == kVK_LeftArrow || code == kVK_RightArrow || code == kVK_UpArrow
            || code == kVK_DownArrow || code == kVK_Space))
      if isSwitchKey {
        let now = Date()
        sawSwitchKey = true
        choseAt = now
        chosePid = nil
        explicitSwitchAt = now
        leftApp = nil
        // Do not cancel a UserChoice created milliseconds ago by this exact shortcut's activation racing ahead of the tap.
        if let old = userChoice, -old.at.timeIntervalSinceNow > 0.05 {
          notifyLeft(old.pid)
          userChoice = nil
        }
      }
      return
    }
    if type == .flagsChanged {
      var flags: NSEvent.ModifierFlags = []
      if event.flags.contains(.maskCommand) { flags.insert(.command) }
      if event.flags.contains(.maskControl) { flags.insert(.control) }
      sawModifiers(flags)
      return
    }
    let cg = event.location
    let point = CGPoint(x: cg.x, y: CGDisplayBounds(CGMainDisplayID()).height - cg.y)
    let plain = type == .leftMouseDown
      && event.flags.intersection([.maskCommand, .maskControl, .maskAlternate]).isEmpty
    let hasCommand = event.flags.contains(.maskCommand)
    sawClick(
      isLeft: type == .leftMouseDown, plain: plain, hasCommand: hasCommand,
      at: point, cgPoint: cg, fromTap: true)
  }

  /// Notices when the user asks for another app (fallback when CGEventTap is unavailable).
  private func saw(_ event: NSEvent) {
    if event.type == .flagsChanged {
      sawModifiers(event.modifierFlags.intersection([.command, .control]))
    } else {
      let plain = event.type == .leftMouseDown
        && event.modifierFlags.intersection([.command, .control, .option]).isEmpty
      let hasCommand = event.modifierFlags.contains(.command)
      let loc = NSEvent.mouseLocation
      let cg = CGPoint(x: loc.x, y: CGDisplayBounds(CGMainDisplayID()).height - loc.y)
      sawClick(
        isLeft: event.type == .leftMouseDown, plain: plain, hasCommand: hasCommand,
        at: loc, cgPoint: cg, fromTap: false)
    }
  }

  private func sawModifiers(_ now: NSEvent.ModifierFlags) {
    let released = held.subtracting(now)
    let switcher = released.contains(.command) && isAppSwitcherOpen
    if !released.isEmpty, sawSwitchKey || switcher {
      let at = Date()
      choseAt = at
      chosePid = nil
      explicitSwitchAt = at
      leftApp = nil
      if let old = userChoice, -old.at.timeIntervalSinceNow > 0.05 {
        notifyLeft(old.pid)
        userChoice = nil
      }
    }
    if now.isEmpty { sawSwitchKey = false }
    held = now
  }

  private func sawClick(
    isLeft: Bool, plain: Bool, hasCommand: Bool, at point: CGPoint, cgPoint: CGPoint, fromTap: Bool
  ) {
    let now = Date()
    let hit = windowInfo(at: point)
    if fromTap { lastTapMouseDown = (at: now, pid: hit?.pid) }
    let inTrafficLights = hit?.bounds.map { Self.isInTrafficLights(cgPoint, in: $0) } ?? false

    if let hit, hit.layer == 0, plain, keeps(hit.pid) {
      // The listen-only tap can arrive ~1 ms after WindowServer already flipped frontmostApplication to hit.pid;
      // prefer `users` (still the previous app) or an existing choice's previousPid so driver send-backs are still caught.
      let existing = (userChoice?.pid == hit.pid) ? userChoice : nil
      let carried = existing.flatMap { -$0.at.timeIntervalSinceNow < 0.25 ? $0.previousPid : nil }
      let wsPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
      let prev = [users?.processIdentifier, wsPid, carried]
        .compactMap { $0 }
        .first { $0 != hit.pid }
      clickedAt = now
      clickedPid = hit.pid
      choseAt = now
      chosePid = hit.pid
      leftApp = nil
      if var same = existing, same.window == hit.window, -same.at.timeIntervalSinceNow < 0.25 {
        same.pendingUntil = now.addingTimeInterval(Self.pendingTime)
        userChoice = same
        return
      }
      choiceSeq += 1
      let choice = UserChoice(
        id: choiceSeq, pid: hit.pid, window: hit.window,
        previousPid: prev, at: now, cgPoint: cgPoint,
        pendingUntil: now.addingTimeInterval(Self.pendingTime))
      userChoice = choice
      // Never run the non-activation fallback on traffic-light close/minimize/zoom clicks.
      if choice.previousPid != nil, !inTrafficLights { scheduleActivationCheck(choice) }
      return
    }
    let leavingKeptPid: pid_t? = {
      if let old = userChoice, old.pid != hit?.pid { return old.pid }
      if let current = users?.processIdentifier, current != hit?.pid, keeps(current) { return current }
      return nil
    }()
    if let old = userChoice { notifyLeft(old.pid) }
    userChoice = nil

    // Plain or Option-click on another normal (non-launcher, non-traffic-light) app window.
    if let hit, hit.layer == 0, isLeft,
      let targetApp = NSRunningApplication(processIdentifier: hit.pid),
      !Self.launchers.contains(targetApp.bundleIdentifier ?? "")
    {
      if plain, !inTrafficLights {
        if let leavingKeptPid {
          leftApp = (pid: leavingKeptPid, until: now.addingTimeInterval(Self.protectTime))
          notifyLeft(leavingKeptPid)
        }
        if hit.pid != users?.processIdentifier {
          clickedAt = now
          clickedPid = hit.pid
          choseAt = now
          chosePid = hit.pid
          // Update users immediately so a stale driver bring_to_front arriving before AppKit activation is pushed back.
          if !keeps(hit.pid) {
            users = targetApp
            usersWindow = hit.window
          }
        } else if !keeps(hit.pid) {
          usersWindow = hit.window
        }
      } else {
        // Modified click (e.g. Option/Cmd-click) or traffic-light button: do not lock out a return or switch `users`.
        leftApp = nil
        if !hasCommand, !inTrafficLights, hit.pid != users?.processIdentifier {
          clickedAt = now
          clickedPid = hit.pid
          choseAt = now
          chosePid = hit.pid
        }
      }
      return
    }
    // Right-click on an ordinary layer-0 window: record its specific pid (not a wildcard) so another app's agent menu isn't exempted.
    if let hit, hit.layer == 0, !isLeft {
      leftApp = nil
      if hit.pid != users?.processIdentifier || users?.bundleIdentifier == "com.apple.finder" {
        clickedAt = now
        clickedPid = hit.pid
      }
      return
    }
    // Dock, Finder, Spotlight, menu bar, or non-layer-0 (e.g. floating palette / app status menu):
    // preserve `hit.pid` for non-launcher apps so user-opened palette menus stay confirmed.
    leftApp = nil
    if hit?.pid != users?.processIdentifier || users?.bundleIdentifier == "com.apple.finder" {
      clickedAt = now
      let hitBundle = hit.flatMap { NSRunningApplication(processIdentifier: $0.pid)?.bundleIdentifier }
      let isLauncher = hitBundle.map { Self.launchers.contains($0) } ?? true
      clickedPid = isLauncher ? nil : hit?.pid
      if isLeft {
        choseAt = clickedAt
        chosePid = nil
        explicitSwitchAt = clickedAt
      }
    }
  }

  /// Whether the user recently performed a Space-switch gesture (3-finger trackpad gesture event type 30,
  /// Space/app switch shortcut, or Mission Control / Dock click).
  private func hadUserSpaceGesture() -> Bool {
    if sawSwitchKey || -explicitSwitchAt.timeIntervalSinceNow <= Self.choiceTime
      || -clickedAt.timeIntervalSinceNow <= Self.choiceTime
    {
      return true
    }
    // macOS delivers 3-finger Space swipes as CGEventType rawValue 30 (NSEvent.EventType.gesture).
    if let gesture = CGEventType(rawValue: 30),
      CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: gesture) < 0.8
    {
      return true
    }
    return false
  }

  /// Standard macOS close/minimize/zoom traffic-light buttons sit in the window's top-left titlebar corner.
  private static func isInTrafficLights(_ cgPoint: CGPoint, in bounds: CGRect) -> Bool {
    let dx = cgPoint.x - bounds.minX
    let dy = cgPoint.y - bounds.minY
    return dx >= 0 && dx < 80 && dy >= 0 && dy < 32
  }

  /// Whether the Cmd+Tab app switcher (a centered floating Dock window not touching screen edges) is visible.
  private var isAppSwitcherOpen: Bool {
    let dockPids = NSRunningApplication.runningApplications(withBundleIdentifier: "com.apple.dock")
      .map(\.processIdentifier)
    guard !dockPids.isEmpty else { return false }
    let screen = CGDisplayBounds(CGMainDisplayID())
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
    return all.contains { info in
      guard let pid = info[kCGWindowOwnerPID as String] as? pid_t, dockPids.contains(pid),
        let layer = info[kCGWindowLayer as String] as? Int, layer >= 20,
        let box = info[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: box)
      else { return false }
      return rect.width >= 100 && rect.height >= 100
        && rect.minX > screen.minX + 10 && rect.maxX < screen.maxX - 10
        && rect.minY > screen.minY + 10 && rect.maxY < screen.maxY - 10
    }
  }

  /// It still is while the app that was picked there comes to the front.
  private var isSpotlightOpen: Bool {
    let pids = Self.spotlight.flatMap(NSRunningApplication.runningApplications).map(\.processIdentifier)
    return pids.contains { SkyLight.topWindow(of: $0) != nil }
  }

  private func windowInfo(at point: CGPoint) -> (pid: pid_t, window: CGWindowID, layer: Int, bounds: CGRect?)? {
    let number = NSWindow.windowNumber(at: point, belowWindowWithWindowNumber: 0)
    guard number > 0 else { return nil }
    let id = CGWindowID(number)
    let info = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first
    guard let pid = info?[kCGWindowOwnerPID as String] as? pid_t else { return nil }
    let layer = info?[kCGWindowLayer as String] as? Int ?? 0
    let box = info?[kCGWindowBounds as String] as? NSDictionary
    let bounds = box.flatMap(CGRect.init(dictionaryRepresentation:))
    // Normalize fullscreen toolbar strip hits to the owning content window, while keeping original `bounds` for traffic-light checks.
    let resolved = layer == 0 ? SkyLight.resolveContentWindow(id, pid: pid) : id
    return (pid, resolved, layer, bounds)
  }
}
