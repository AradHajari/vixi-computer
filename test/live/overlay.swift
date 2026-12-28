// Checks the overlay, the live preview's pictures and the floating window with real windows: `npm run test:overlay`. It draws
// on the screen for about two minutes, so it is not part of `npm test`. The one rule above all: no border without its window, and
// none missing on it. The pictures it leaves in the folder of its second argument are for somebody to look at.
import AppKit

if CommandLine.arguments.contains("--window") { Subject.run() }
setvbuf(stdout, nil, _IOLBF, 0)

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
private let users = NSWorkspace.shared.frontmostApplication
/// Dark, and under the window, so that a film has nothing of the user's in it. It stays there also when somebody clicks on it.
private let ground = NSWindow(
  contentRect: Subject.frame.insetBy(dx: -60, dy: -60), styleMask: .borderless, backing: .buffered, defer: false)
ground.backgroundColor = NSColor(srgbRed: 0.05, green: 0.1, blue: 0.2, alpha: 1)
ground.isReleasedWhenClosed = false
ground.level = .init(-1)

private let overlay = Overlay()
private var window = Subject()

/// For a border without its window: what the window server needs to tell and the overlay to act, two frames of a display that
/// shows 60 of them.
private let most = 0.034
private var longest = 0.0

/// Watches while something is done to the window, and for a while after. `speed` is the window's own, in points a second.
/// `late` is how long the border may be missing on the window or not in its place: macOS is busy when it has brought one back,
/// and the most when that was in full screen or on another Space. `alone` is how long it may be seen without the window.
private func scene(
  _ name: String, speed: Double = 0, late: Double = 0.1, alone limit: Double = most, after seconds: Double = 0.6,
  _ act: () -> Void
) {
  let film = run { [window, overlay] in
    try await Film(of: [getpid(), window.pid, overlay.pid], reach: 5 + Int(speed * most))
  }
  // While a recording begins, the window server is silent for up to half a second, and nobody can hide anything.
  pause(0.8)
  let panels = overlay.panels(on: window)
  let hasBorder = { panels.first.map { Desk.seen($0).isVisible && Desk.spaces(of: $0).contains(Desk.here) } == true }
  let hadBorder = hasBorder()
  let watch = Watch(window.id, panels)
  pause(0.1)
  act()
  pause(seconds)
  let worst = watch.end()
  run { await film.stop() }
  let filmed = film.worst?.seconds ?? 0
  let alone = max(worst.alone.most, worst.aloneInList.most, filmed)
  let amiss = max(worst.bare.most, worst.behind, worst.under.most)
  longest = max(longest, alone)
  let ms = { (seconds: Double) in String(format: "%.1f", seconds * 1000) }
  check(
    "\(name): alone \(ms(filmed)) ms on \(film.count) frames of film, \(ms(worst.alone.most)) for the window server,"
      + " \(ms(worst.aloneInList.most)) in its list"
      + " | missing \(ms(worst.bare.most)), behind \(ms(worst.behind)), under it \(ms(worst.under.most))"
      + " | \(worst.looks) looks, \(ms(worst.gap)) apart at most", alone <= limit && amiss <= late)
  let isSeen = Desk.seen(window.id).isVisible && Desk.spaces(of: window.id).contains(Desk.here)
  let hasSeenIt = film.count > 0 && film.hasWindow == isSeen && (film.hasSeenBorder || !hadBorder && !hasBorder())
  check("\(name): the film has seen it", hasSeenIt)
  if !hasSeenIt { save(film.end, as: "\(name) end") }
  save(film.worst?.image, as: "\(name) alone")
  save(film.between, as: "\(name) between")
}

/// How many pixels of a picture are quite red, quite green, and of the colour of the border on its left edge.
private func colors(_ answer: [String: Any?]) -> (red: Int, green: Int, border: Bool) {
  // A picture has the colours of its display, and `colorAt` gives their bare numbers.
  guard let bitmap = bitmap(answer)?.converting(to: .sRGB, renderingIntent: .default) else { return (0, 0, false) }
  var (red, green) = (0, 0)
  for x in stride(from: 0, to: bitmap.pixelsWide, by: 8) {
    for y in stride(from: 0, to: bitmap.pixelsHigh, by: 8) {
      let color = bitmap.colorAt(x: x, y: y)!
      if color.redComponent > 0.85, color.greenComponent < 0.2, color.blueComponent < 0.15 { red += 1 }
      if color.greenComponent > 0.85, color.redComponent < 0.5, color.blueComponent < 0.5 { green += 1 }
    }
  }
  let edge = bitmap.colorAt(x: 2, y: bitmap.pixelsHigh / 2)!
  return (red, green, edge.redComponent > 0.7 && edge.greenComponent < 0.6)
}
private func checkPicture(_ place: String) {
  let answer = look(at: window, overlay)
  let seen = colors(answer)
  save(bitmap(answer)?.cgImage, as: place)
  check(
    "\(place): the picture has the border and the app's popover, and not its other document",
    seen.border && seen.green > 50 && seen.red < 50)
}

/// While things move, a picture has no more pixels across than somebody can see, and at rest it has all.
private func checkPixels() {
  let px = 700.0
  let scale = ui { NSScreen.screens[0].backingScaleFactor }
  for points in [900.0, 300] {
    window.does("size \(Int(points)) 400")
    window.does("grey")
    pause(0.3)
    window.does("white")
    var answer = look(at: window, overlay, px: px)
    let moving = bitmap(answer)?.pixelsWide ?? 0
    // Vixi's bar may still be on its way.
    wait {
      answer = look(at: window, overlay, hash: answer["hash"] as? String, ms: 1500, px: px)
      return answer["sharp"] as? Bool == true && answer["data"] != nil
    }
    let still = bitmap(answer)?.pixelsWide ?? 0
    check(
      "a window \(Int(points)) points wide: \(moving) pixels across while it changes, and then \(still)",
      moving == Int(min(px, points * scale)) && still == Int(points * scale))
  }
  window.does("size 900 560")
  window.does("move 220 200")
  pause(0.3)
}

/// The agent goes on working in it: nothing is on the screen, but the picture is live and nobody says that it is closed.
private func checkOutOfSight(_ name: String) {
  let panels = overlay.panels(on: window)
  check("\(name): nothing of the overlay is on the screen", !panels.contains { Desk.seen($0).isVisible })
  let first = look(at: window, overlay)
  window.does("grey")
  pause(0.2)
  let second = look(at: window, overlay, hash: first["hash"] as? String)
  save(bitmap(second)?.cgImage, as: name)
  check("\(name): the picture is still live", bitmap(first) != nil && bitmap(second) != nil)
  window.does("white")
  // Longer than the overlay waits for a window that is closed, and than it looks at every frame.
  pause(2.4)
  check("\(name): nobody says that the window is closed", overlay.heard("window_closed") == nil)
  let before = overlay.work
  pause(1)
  let percent = (overlay.work - before) * 100
  check("\(name): the overlay rests, with \(String(format: "%.1f", percent)) % of a processor", percent < 3)
}

/// In a window as narrow as Calculator's the bar has its buttons, and nothing of a title that nobody could read.
private func checkNarrow() {
  window.does("size 230 560")
  pause(0.3)
  let bar = Desk.seen(overlay.panels(on: window)).first { $0.frame.height == 44 }?.frame.width ?? 0
  save(bitmap(look(at: window, overlay))?.cgImage, as: "narrow")
  check("narrow: the bar is \(Int(bar)) points wide, as its buttons are", bar > 100 && bar < 205)
  window.does("size 900 560")
  pause(0.3)
}

private func checkInPlace() {
  overlay.use(window)
  wait { overlay.panels(on: window).count == 3 }
  wait { overlay.panels(on: window).first.map { Desk.seen($0).isVisible } == true }
  pause(0.3)
  checkNarrow()
  window.does("cover")
  pause(0.2)
  checkPicture("here")
  scene("raise", late: 0.05) {
    for _ in 0..<4 {
      window.does("raise")
      pause(0.12)
      window.does("cover")
      pause(0.12)
    }
    window.does("uncover")
  }
  scene("move", speed: 375, late: 0.05) {
    for step in 0..<60 {
      window.does("move \(220 + step * 3) \(200 + step)")
      pause(0.008)
    }
  }
  scene("resize", speed: 375, late: 0.05) {
    for step in 0..<60 {
      window.does("size \(900 - step * 3) \(560 - step * 2)")
      pause(0.008)
    }
  }
  window.does("move 220 200")
  checkPixels()
  scene("sheet", late: 0.05) {
    window.does("sheet")
    pause(0.6)
    window.does("unsheet")
  }
  scene("transparent") {
    window.does("clear")
    pause(0.2)
    window.does("solid")
  }
  for (away, back) in [("minimize", "restore"), ("hide", "show")] {
    scene(away, after: 0.8) { window.does(away) }
    checkOutOfSight(away)
    scene(back, after: 0.9) { window.does(back) }
    checkPicture("after \(back)")
  }
}

/// macOS takes all windows from their places.
private func checkMissionControl() {
  typealias Send = @convention(c) (CFString, Int32) -> Int32
  guard let send = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CoreDockSendNotification") else {
    return skip("Mission Control: this macOS has no way to open it")
  }
  let toggle = { _ = unsafeBitCast(send, to: Send.self)("com.apple.expose.awake" as CFString, 0) }
  // After some seconds the overlay looks less often.
  for (name, seconds) in [("Mission Control", 0.5), ("Mission Control for a while", 2.6)] {
    var isOpen = false
    // Nothing tells when it opens, and the window server is slow to answer just then: some frames pass until a look shows it.
    scene(name, alone: 0.06, after: 0.9) {
      toggle()
      isOpen = wait(2) { !Desk.seen(window.id).isThere }
      pause(seconds)
      toggle()
    }
    if !isOpen { skip("\(name): it did not open") }
  }
}

/// The window and all that is seen of the overlay are on these Spaces, and the user is or is not.
private func checkSpaces(_ name: String, _ spaces: Set<UInt64>, isHere: Bool) {
  let seen = { overlay.panels(on: window).filter { Desk.seen($0).isVisible }.map { Desk.spaces(of: $0) } }
  let isRight = wait(1) { Desk.spaces(of: window.id) == spaces && seen() == [spaces, spaces] }
  check("\(name): window and border are on \(spaces.sorted()), the user on \(Desk.here)", isRight && spaces.contains(Desk.here) == isHere)
  if !isRight { print("     the window is on \(Desk.spaces(of: window.id).sorted()), the overlay on \(seen())") }
}

private func checkElsewhere() {
  let home = Desk.here
  scene("the user goes to another Space", after: 1) {
    window.does("stage")
    wait { Desk.here != home }
  }
  let other = Desk.here
  guard other != home else { return skip("other Spaces: the test's window did not go to full screen") }
  checkSpaces("elsewhere", [home], isHere: false)
  checkPicture("elsewhere")
  startAgain("started while it is elsewhere", [home])

  var hasGone = true
  scene("the user goes there and back", after: 0.8) {
    for _ in 0..<3 {
      window.does("front")
      hasGone = wait { Desk.here == home } && hasGone
      pause(0.4)
      window.does("there")
      hasGone = wait { Desk.here == other } && hasGone
      pause(0.4)
    }
  }
  if !hasGone { skip("the user goes there and back: macOS did not go to the other Space") }

  window.does("guest")
  scene("the window moves to the user's Space and away", late: 0.5, after: 0.4) {
    for _ in 0..<3 {
      window.does("space \(other)")
      pause(0.4)
      window.does("space \(home)")
      pause(0.4)
    }
  }
  window.does("space \(other)")
  checkSpaces("moved here", [other], isHere: true)
  window.does("space \(home)")
  checkSpaces("moved away", [home], isHere: false)
  window.does("everywhere")
  checkSpaces("on all Spaces", [home, other], isHere: true)
  window.does("somewhere")
  window.does("space \(home)")

  scene("the user comes back", late: 0.5) {
    window.does("unstage")
    wait { Desk.here == home }
    pause(0.8)
    window.does("clean")
  }
  checkSpaces("back", [home], isHere: true)
}

private func startAgain(_ name: String, _ spaces: Set<UInt64>) {
  overlay.leave(window)
  wait { overlay.panels(on: window).isEmpty }
  overlay.use(window)
  checkSpaces(name, spaces, isHere: false)
  checkPicture(name)
}

private func checkFullScreen() {
  let home = Desk.here
  ui { [ground] in ground.orderFrontRegardless() }
  window.does("front")
  pause(0.3)
  scene("full screen", late: 0.5, after: 1) {
    window.does("full")
    wait { Desk.here != home }
  }
  let other = Desk.here
  guard other != home else { return skip("full screen: macOS refused") }
  checkSpaces("in full screen", [other], isHere: true)
  checkPicture("in full screen")
  scene("the user leaves the full screen", after: 0.8) {
    // macOS goes to the Space of an ordinary window only.
    ui { [ground] in
      ground.level = .normal
      app.activate(ignoringOtherApps: true)
      ground.makeKeyAndOrderFront(nil)
    }
    wait { Desk.here == home }
    ui { [ground] in ground.level = .init(-1) }
  }
  if Desk.here == home {
    checkSpaces("in full screen, the user elsewhere", [other], isHere: false)
    startAgain("started while it is in full screen elsewhere", [other])
    scene("the user comes to the full screen", after: 0.8) {
      window.does("front")
      wait { Desk.here == other }
    }
  } else {
    skip("in full screen, the user elsewhere: macOS did not go back")
  }
  scene("out of full screen", late: 0.5, after: 1) {
    window.does("full")
    wait { Desk.here == home }
  }
  checkSpaces("out of full screen", [home], isHere: true)
}

private func checkEnd() {
  let isTold = { overlay.heard("window_closed")?["windowId"] as? CGWindowID == window.id }
  scene("close", after: 0.8) { window.does("close") }
  check("close: the overlay says so", wait(3, until: isTold))
  window = Subject()
  overlay.use(window)
  wait { overlay.panels(on: window).first.map { Desk.seen($0).isVisible } == true }
  pause(0.4)
  scene("the app is killed") { window.kill() }
  check("the app is killed: the overlay says so", wait(3, until: isTold))
  check(
    "the app is killed: there is no picture of it",
    look(at: window, overlay)["gone"] != nil)
}

Thread.detachNewThread {
  guard CGPreflightScreenCaptureAccess() else {
    print("FAIL no permission for Screen Recording")
    overlay.end()
    exit(1)
  }
  let before = Desk.everywhere
  ui { [ground] in ground.orderFrontRegardless() }
  window.does("raise")
  checkInPlace()
  checkMissionControl()
  checkElsewhere()
  checkFullScreen()
  checkEnd()
  overlay.end()
  checkFloat(ground)
  check("no Space is left behind", wait { Desk.everywhere.isSubset(of: before) })
  print("the longest that a border was alone: \(String(format: "%.1f", longest * 1000)) ms")
  users?.activate()
  exit(failures == 0 ? 0 : 1)
}
app.run()
