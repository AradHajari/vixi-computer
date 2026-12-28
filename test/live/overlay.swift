// Checks the overlay, the live preview's pictures and the floating window with real windows: `npm run test:overlay`. It draws
// on the screen for about five minutes, so it is not part of `npm test`. The one rule above all: no border without its window, and
// none missing on it. The pictures it leaves in the folder of its second argument are for somebody to look at.
import AppKit

if CommandLine.arguments.contains("--window") { Subject.run() }
if CommandLine.arguments.contains("--document") { Document.run() }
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

/// Looks at the window while something is done with it, which says whether it has happened. No picture may be cut off, with a
/// strip of nothing at an edge.
private func checkWhole(_ name: String, _ act: () -> Bool) {
  // Nothing at all is white in a JPEG.
  window.does("grey")
  pause(0.3)
  let looks = Looks(at: window, overlay, px: nil)
  pause(0.2)
  let start = CACurrentMediaTime()
  let hasHappened = act()
  let end = CACurrentMediaTime()
  pause(0.6)
  let (all, gap) = looks.end()
  window.does("white")
  let cut = all.filter { isCut($0.answer) }
  let meanwhile = all.filter { (start...end).contains($0.at) }.count
  let next = (all.first { $0.at > end }?.at ?? end + 99) - end
  save(cut.first.flatMap { bitmap($0.answer) }?.cgImage, as: "\(name) cut off")
  // The card says that it is reconnecting after 3 s without any.
  check(
    "\(name): \(cut.count) of \(all.count) pictures are cut off, \(meanwhile) of them are from meanwhile, \(Int(gap * 1000)) ms"
      + " without one at most, and one \(Int(next * 1000)) ms after the end",
    hasHappened && meanwhile >= 2 && cut.isEmpty && gap < 1 && next <= 0.2)
  if !hasHappened { print("     it has not happened") }
}
/// In a picture with all its pixels: a strip of one is enough.
private func isCut(_ answer: [String: Any?]) -> Bool {
  guard let bitmap = bitmap(answer) else { return true }
  let (width, height) = (bitmap.pixelsWide, bitmap.pixelsHigh)
  return [(0, height / 2), (width - 1, height / 2), (width / 3, 0), (width / 3, height - 1)].contains { x, y in
    let color = bitmap.colorAt(x: x, y: y)!
    return min(color.redComponent, color.greenComponent, color.blueComponent) > 0.8
  }
}
private func moveFast() {
  let end = CACurrentMediaTime() + 2
  var step = 0
  while CACurrentMediaTime() < end {
    step += 1
    window.does("move \(100 + abs(step % 20 - 10) * 40) 200")
    pause(0.002)
  }
}

/// While it moves, and where it is partly outside the display.
private func checkMoved() {
  checkWhole("moved fast") {
    moveFast()
    window.does("move 300 200")
    return wait(0.2) { Desk.seen(window.id).frame.minX == 300 }
  }
  let display = ui { NSScreen.screens[0].frame.size }
  for (edge, x, y) in [("left", -300, 200), ("right", display.width - 600, 200), ("lower", 220, -300)] {
    checkWhole("over the \(edge) edge of the display") {
      window.does("move \(x) \(y)")
      pause(0.6)
      return !CGRect(origin: .zero, size: display).contains(Desk.seen(window.id).frame)
    }
  }
  window.does("hollow")
  let looks = Looks(at: window, nil, px: nil)
  moveFast()
  let (all, gap) = looks.end()
  let empty = all.filter { isCut($0.answer) }.count
  check(
    "moved fast, with nothing at its edges: \(all.count) pictures, \(empty) of them show that, \(Int(gap * 1000)) ms without one at most",
    all.count > 10 && empty == all.count && gap < 0.5)
  window.does("white")
  window.does("move 220 200")
  pause(0.3)
}

/// Where the popover is in a picture, across at so many points from the top, in points.
private func popoverPart(in answer: [String: Any?], at y: Double) -> ClosedRange<Double>? {
  guard let bitmap = bitmap(answer)?.converting(to: .sRGB, renderingIntent: .default) else { return nil }
  let scale = Double(bitmap.pixelsWide) / Subject.frame.width
  let green = (0..<bitmap.pixelsWide).filter {
    let color = bitmap.colorAt(x: $0, y: Int(y * scale))!
    return color.greenComponent > 0.7 && color.redComponent < 0.5 && color.blueComponent < 0.5
  }
  return green.first.map { Double($0) / scale...Double(green.last! + 1) / scale }
}

/// What reaches over the window's edge, and what goes to another window.
private func checkBeside() {
  let name = "a popover over the window's edge"
  let size = { (answer: [String: Any?]) in bitmap(answer).map { [$0.pixelsWide, $0.pixelsHigh] } }
  // Its border may lie over the first points of it.
  let isAtLeft = { (part: ClosedRange<Double>?) in part.map { $0.lowerBound < 12 && abs($0.upperBound - 100) < 4 } ?? false }
  let isAtRight = { (part: ClosedRange<Double>?) in part.map { $0.upperBound > 888 && abs($0.lowerBound - 800) < 4 } ?? false }
  let rest = { () -> [String: Any?] in
    var answer = look(at: window, overlay)
    wait {
      answer = look(at: window, overlay, hash: answer["hash"] as? String, ms: 1500)
      return answer["sharp"] as? Bool == true && answer["data"] != nil
    }
    return answer
  }
  window.does("size 900 560")
  pause(0.3)
  let before = rest()
  window.does("reach 40")
  pause(0.1)
  let first = rest()
  save(bitmap(first)?.cgImage, as: "popover over the edge")
  check(
    "\(name): there is a sharp picture, as large as without, with what of it is on the window",
    first["sharp"] as? Bool == true && size(first) != nil && size(first) == size(before)
      && first["corner"] as? Double == before["corner"] as? Double && isAtLeft(popoverPart(in: first, at: 440)))
  var (last, changes) = (first["hash"] as? String, 0)
  for step in 0..<30 {
    window.does("reach \(step % 2 == 0 ? 140 : 40)")
    pause(0.03)
    let hash = look(at: window, overlay)["hash"] as? String
    if hash != last { changes += 1 }
    last = hash
  }
  // Meanwhile the bar becomes small and the cursor goes.
  check("\(name): what changes beside the window does not change the picture: \(changes) times in 30", last != nil && changes <= 5)

  let looks = { (steps: [String]) -> (all: [(at: Double, answer: [String: Any?])], gap: Double) in
    let looks = Looks(at: window, overlay)
    for step in 0..<120 {
      window.does(steps[step % 2])
      pause(0.03)
    }
    return looks.end()
  }
  // The picture of them all is as large as before, and the window is somewhere else in it.
  var (all, gap) = looks(["reach 40", "reach -40"])
  let parts = all.map { popoverPart(in: $0.answer, at: 440) }
  let (left, right) = (parts.filter(isAtLeft).count, parts.filter(isAtRight).count)
  var wrong = zip(all, parts).filter { !isAtLeft($1) && !isAtRight($1) }.map(\.0)
  save(wrong.first.flatMap { bitmap($0.answer) }?.cgImage, as: "popover wrong")
  check(
    "\(name) and then over the other one: \(left) pictures have it on the left, \(right) on the right and \(wrong.count) elsewhere",
    min(left, right) > 10 && wrong.isEmpty && gap < 0.5)
  window.does("popover")

  window.does("cover")
  (all, gap) = looks(["lend", "return"])
  wrong = all.filter { popoverPart(in: $0.answer, at: 120) != nil }
  save(wrong.first.flatMap { bitmap($0.answer) }?.cgImage, as: "popover lent")
  let kept = all.filter { popoverPart(in: $0.answer, at: 440) != nil }.count
  check(
    "a popover that goes to another document and back: \(wrong.count) of \(all.count) pictures show it there, \(kept) have it here",
    wrong.isEmpty && min(kept, all.count - kept) > 10 && gap < 0.5)
  window.does("uncover")
  pause(0.3)
}

/// The cursor's label is somewhere else, and the bar has another size. Where they were, there is the window, and no hole in it.
private func checkHoles() {
  window.does("grey")
  let cursor = { (x: Int) in
    overlay.say([
      "op": "cursor", "windowId": window.id,
      "cursor": ["action": "move", "label": "Reading the window", "live": true, "at": ["x": x, "y": 250]],
    ])
  }
  let bar = { (state: String) in overlay.say(["op": "set", "windowId": window.id, "state": state, "app": "Check"]) }
  for (name, change) in [
    ("the cursor jumps", { cursor($0 % 2 == 0 ? 150 : 550) }), ("the bar changes", { bar($0 % 2 == 0 ? "takeover" : "active") }),
  ] as [(String, (Int) -> Void)] {
    let looks = Looks(at: window, overlay)
    for step in 0..<150 {
      change(step)
      pause(0.04)
    }
    let all = looks.end().all
    let holes = all.filter { hasHole($0.answer) }
    save(holes.first.flatMap { bitmap($0.answer) }?.cgImage, as: "\(name) hole")
    check("\(name): \(holes.count) of \(all.count) pictures have a hole", all.count > 30 && holes.isEmpty)
  }
  window.does("white")
  pause(0.3)
}
/// White, as nothing at all is in a JPEG, and longer than a stroke of a letter.
private func hasHole(_ answer: [String: Any?]) -> Bool {
  guard let bitmap = bitmap(answer) else { return true }
  return stride(from: 50, to: bitmap.pixelsHigh - 10, by: 4).contains { y in
    var length = 0
    return (10..<bitmap.pixelsWide - 10).contains { x in
      let color = bitmap.colorAt(x: x, y: y)!
      length = min(color.redComponent, color.greenComponent, color.blueComponent) > 0.95 ? length + 1 : 0
      return length > 24
    }
  }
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
  checkMoved()
  checkBeside()
  checkHoles()
  checkPixels()
  checkParts()
  checkRaises()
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

/// The border and the bar are over what belongs to the window, and under any other that the user puts on top of it.
private func checkOrder(_ name: String, over: CGSize? = nil, under: CGSize? = nil) {
  let panels = overlay.panels(on: window).filter { Desk.seen($0).isVisible }
  let place = { (id: CGWindowID) -> Int? in
    let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly], 0) as? [[String: Any]] ?? []
    return all.firstIndex { $0[kCGWindowNumber as String] as? CGWindowID == id }
  }
  let part = { (size: CGSize) in Desk.order(of: window.pid).first { $0.size == size }.flatMap { place($0.id) } }
  let isRight = wait(1) {
    let ours = panels.compactMap(place)
    guard ours.count == panels.count, ours.count >= 2, let its = place(window.id), ours.max()! < its else { return false }
    let isOver = over.map { part($0).map { ours.max()! < $0 } ?? false } ?? true
    let isUnder = under.map { part($0).map { $0 < ours.min()! } ?? false } ?? true
    return isOver && isUnder
  }
  check(name, isRight)
  if !isRight { print("     from the front: the overlay \(panels.compactMap(place)), the app \(Desk.order(of: window.pid).map { ($0.size, place($0.id) ?? -1) })") }
}
private let popover = CGSize(width: 200, height: 80)
private let document = CGSize(width: 300, height: 160)

private func checkParts() {
  checkOrder("the border is over a popover", over: popover)
  window.does("sheet")
  pause(0.6)
  checkOrder("the border is over a sheet", over: CGSize(width: 400, height: 200))
  window.does("unsheet")
  pause(0.6)
  window.does("cover")
  checkOrder("the border is under a smaller window of the same app", over: popover, under: document)
  window.does("uncover")
}

/// What the user has, or has stopped, has no border from the start.
private func checkQuietStart() {
  for state in ["takeover", "stopped"] {
    overlay.leave(window)
    wait { overlay.panels(on: window).isEmpty }
    let film = run { [window, overlay] in try await Film(of: [getpid(), window.pid, overlay.pid], reach: 5) }
    pause(0.8)
    overlay.say(["op": "set", "windowId": window.id, "state": state, "app": "Check"])
    let hasBar = wait(2) { overlay.panels(on: window).contains { Desk.seen($0).isVisible } }
    pause(0.6)
    run { await film.stop() }
    check(
      "started in \(state): the bar is there, and no border on \(film.count) frames of film",
      hasBar && film.count > 0 && film.hasWindow && !film.hasSeenBorder)
  }
  overlay.leave(window)
  wait { overlay.panels(on: window).isEmpty }
  overlay.use(window)
  wait { overlay.panels(on: window).first.map { Desk.seen($0).isVisible } == true }
  pause(0.4)
}

/// Its app makes the window so small that there is nothing to see, for longer than one that is gone is waited for.
private func checkTiny() {
  let size = Desk.seen(window.id).frame.size
  window.does("size 1 1")
  let isTiny = wait(1) { let now = Desk.seen(window.id).frame; return now.width <= 1 || now.height <= 1 }
  pause(3)
  window.does("size \(size.width) \(size.height)")
  let isBack = wait(1) { overlay.panels(on: window).first.map { Desk.seen($0).isVisible && Desk.seen($0).frame.size == size } == true }
  check("a window that was one point wide for a while has its border again", isTiny && isBack && overlay.heard("window_closed") == nil)
  if !isTiny { print("     it was \(Desk.seen(window.id).frame.size)") }
}

/// Of an app with several windows, only the one that is asked for may come to the front, and none if it is gone.
private func checkOnly() {
  window.does("cover")
  pause(0.3)
  let front = { NSWorkspace.shared.frontmostApplication?.processIdentifier }
  let before = front()
  KeyWindow.bringForward(window.pid, 4_000_000_000, only: true)
  pause(0.4)
  check("a window that is gone brings no other of its app to the front", front() == before && before != window.pid)
  window.does("uncover")
}

/// An agent writes into a new document and closes it in the same breath. The app has to ask what is to become of the text.
private func checkShortcutAfterText() {
  guard AXIsProcessTrusted() else {
    return skip("a shortcut after a text: this terminal has no permission for Accessibility")
  }
  let (process, output) = (Process(), Pipe())
  process.executableURL = Bundle.main.executableURL
  process.arguments = ["--document"]
  (process.standardInput, process.standardOutput) = (Pipe(), output)
  try! process.run()
  defer { process.terminate(); Darwin.kill(process.processIdentifier, SIGKILL) }
  let id = CGWindowID(String(decoding: output.fileHandleForReading.availableData, as: UTF8.self).trimmingCharacters(in: .newlines))!
  let app = AXUIElementCreateApplication(process.processIdentifier)
  AXUIElementSetMessagingTimeout(app, 1)
  pause(0.6)
  let asks = { ((app.value(kAXWindowsAttribute) as [AXUIElement]?)?.first?.value(kAXChildrenAttribute) as [AXUIElement]?)?
    .contains { $0.value(kAXRoleAttribute) == kAXSheetRole } == true }
  do {
    try KeyWindow.moveForAgent(in: process.processIdentifier, to: id)
    let field = app.element(kAXFocusedUIElementAttribute)
    let isSet = field.map { AXUIElementSetAttributeValue($0, kAXSelectedTextAttribute as CFString, "one" as CFString) } == .success
    check("a new document takes a text", isSet)
    try Keys.press([KeyPress(key: "w", modifiers: ["cmd"])], window: id, mouse: nil) { false }
  } catch { check("cmd+w goes to a new document: \(error)", false) }
  check("cmd+w right after a text: the app asks about it, and does not hang", wait(4, until: asks))
}

/// The bar of an idle session is only the logo, and opens under the user's pointer.
private func checkSmallBar() {
  guard AXIsProcessTrusted() else {
    return skip("the small bar opens under the pointer: this terminal has no permission for Accessibility")
  }
  let bar = { [window, overlay] in overlay.panels(on: window).map { Desk.seen($0).frame }.first { $0.height == 44 } ?? .zero }
  let home = CGEvent(source: nil)!.location
  let point = { (to: CGPoint) in
    for step in [CGPoint(x: to.x, y: to.y - 30), CGPoint(x: to.x, y: to.y - 2), to] {
      CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: step, mouseButton: .left)?.post(tap: .cghidEventTap)
      pause(0.03)
    }
  }
  overlay.say(["op": "set", "windowId": window.id, "state": "idle", "app": "Check"])
  check("the bar is small when nothing happens", wait(2) { bar().width == 44 })
  pause(0.3)
  point(CGPoint(x: bar().midX, y: bar().midY))
  check("the small bar opens under the pointer", wait(1) { bar().width > 150 })
  point(home)
  check("the bar is small again when the pointer goes", wait(1) { bar().width == 44 })
  overlay.use(window)
  wait { bar().width > 150 }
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

/// An app that raises its window puts it over the border, which has to be back before the display shows that.
private func checkRaised(_ name: String, _ act: () -> Void) {
  let film = run { [window, overlay] in try await Film(of: [getpid(), window.pid, overlay.pid], reach: 5) }
  pause(0.8)
  act()
  // At every moment between two frames.
  for step in 0..<40 {
    window.does("raise")
    pause(0.1 + Double(step % 9) * 0.0019)
  }
  run { await film.stop() }
  check("\(name), and its app raises it 40 times: \(film.bare) of \(film.count) frames without the border", film.hasSeenBorder && film.bare == 0)
  if film.bare > 0 { save(film.between, as: "\(name) raised") }
}
/// While no other window is over it, the border is over all windows of its level, so that one that comes over it is seen below
/// the border until the overlay is told.
private func checkCovered() {
  let place = Film.cover
  let cover = ui { () -> NSWindow in
    let top = NSScreen.screens[0].frame.height
    let cover = NSWindow(
      contentRect: NSRect(x: place.minX, y: top - place.maxY, width: place.width, height: place.height),
      styleMask: .borderless, backing: .buffered, defer: false)
    cover.isReleasedWhenClosed = false
    cover.backgroundColor = NSColor(srgbRed: 0.1, green: 0.3, blue: 0.9, alpha: 1)
    return cover
  }
  defer { ui { cover.close() } }
  let show = { ui { cover.orderFrontRegardless() } }
  let films = { (name: String, frames: Int, act: () -> Void) in
    window.does("raise")
    let film = run { [window, overlay] in try await Film(of: [getpid(), window.pid, overlay.pid], reach: 5) }
    pause(0.8)
    act()
    pause(0.3)
    run { await film.stop() }
    ui { cover.orderOut(nil) }
    check("\(name): the border is on it for \(film.over) frames in a row at most", film.isCovered && film.over <= frames)
  }

  let comes = { (times: Int) in
    for step in 0..<times {
      show()
      pause(0.2 + Double(step % 9) * 0.0019)
      // Opened in front, raised, and moved there from beside it.
      if step % 3 == 0 { window.does("raise") } else if step % 3 == 1 { ui { cover.orderOut(nil) } } else {
        let beside = NSPoint(x: place.minX - 320, y: cover.frame.minY)
        ui { cover.setFrameOrigin(beside) }
        pause(0.5)
        for part in 1...20 {
          ui { cover.setFrameOrigin(NSPoint(x: beside.x + 16 * Double(part), y: beside.y)) }
          pause(0.016)
        }
      }
      pause(0.2)
    }
  }
  films("another window comes over it 12 times", 2) { comes(12) }

  // Twice as many threads as there are processors.
  var isBusy = true
  let lock = NSLock()
  for _ in 0..<ProcessInfo.processInfo.activeProcessorCount * 2 {
    Thread.detachNewThread { while lock.withLock({ isBusy }) { for _ in 0..<100_000 { _ = CACurrentMediaTime() } } }
  }
  films("the same 6 times while all processors are busy", 6) { comes(6) }
  lock.withLock { isBusy = false }

  // Nothing can take it down before the overlay runs again.
  var time: Double?
  films("the overlay hangs for half a second", 36) {
    kill(overlay.pid, SIGSTOP)
    show()
    pause(0.5)
    kill(overlay.pid, SIGCONT)
    let start = CACurrentMediaTime()
    let panels = overlay.panels(on: window).filter { Desk.seen($0).isVisible }
    let place = { (id: CGWindowID) in Desk.order.firstIndex(of: id) ?? 0 }
    if wait(1, until: { panels.allSatisfy { place($0) > place(CGWindowID(cover.windowNumber)) } }) { time = CACurrentMediaTime() - start }
  }
  check("the overlay hangs: below the other window \(time.map { "\(Int($0 * 1000))" } ?? "more than 1000") ms after that", time.map { $0 < 0.1 } == true)

  let levels: [(String, NSWindow.Level)] = [
    ("a floating panel", .floating), ("a modal panel", .modalPanel), ("the Dock", .init(Int(CGWindowLevelForKey(.dockWindow)))),
    ("the menu bar", .mainMenu), ("a status window", .statusBar), ("a menu", .popUpMenu),
    ("a tooltip", .init(Int(CGWindowLevelForKey(.helpWindow)))),
  ]
  for (name, level) in levels {
    ui { cover.level = level }
    films("on the level of \(name)", 0) {
      show()
      pause(0.2)
      window.does("raise")
    }
  }
}
private func checkRaises() {
  checkRaised("the window is in front") {}
  window.does("cover")
  checkRaised("a window of the same app is over it") { window.does("cover") }
  window.does("uncover")
  checkCovered()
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

  if AXIsProcessTrusted() {
    KeyWindow.bringForward(window.pid, window.id)
    pause(0.8)
    check("a window that Vixi puts back in front takes nobody to another Space", Desk.here == other)
    KeyWindow.bringForward(window.pid, window.id, only: true)
    let hasCome = wait(1.5) { Desk.here == home && overlay.panels(on: window).first.map { Desk.seen($0).isVisible } == true }
    check("a window the user asks for takes them to its Space, also from a full screen of the same app", hasCome)
    window.does("there")
    wait(2) { Desk.here == other }
    pause(0.4)
  } else {
    skip("a window the user asks for on another Space: this terminal has no permission for Accessibility")
  }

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

  let place = Desk.seen(window.id).frame
  checkWhole("the user comes back to it") {
    window.does("front")
    // Its Space slides in, and the window with it.
    return wait { Desk.here == home && Desk.seen(window.id).drawn == place }
  }
  window.does("there")
  wait { Desk.here == other }
  pause(0.4)
  checkRaised("the user comes back") {
    window.does("front")
    wait { Desk.here == home }
  }
  window.does("there")
  check("the user goes there again", wait { Desk.here == other })
  pause(0.4)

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
  wait(1) { Desk.spaces(of: window.id).isSuperset(of: [home, other]) }
  checkSpaces("on all Spaces", Desk.spaces(of: window.id).union([home, other]), isHere: true)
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

/// The user has assigned the window to all desktops. The full screen windows of other apps have none of them on their Spaces.
private func checkAllDesktops() {
  let home = Desk.here
  window.does("desktops")
  if !wait(0.5, until: { Desk.spaces(of: window.id).count > 1 }) { skip("several desktops: there is only one here") }
  defer {
    window.does("somewhere")
    window.does("space \(home)")
    checkSpaces("on one desktop again", [home], isHere: true)
  }
  let desktops = Desk.spaces(of: window.id)
  checkSpaces("on all desktops", desktops, isHere: true)
  scene("on all desktops: move", speed: 375, late: 0.05) {
    for step in 0..<30 {
      window.does("move \(220 + step * 3) \(200 + step)")
      pause(0.008)
    }
  }
  window.does("move 220 200")
  let other = Subject()
  other.does("close")
  defer { other.kill() }
  scene("another app goes to full screen", after: 1) {
    other.does("stage")
    wait { Desk.here != home }
  }
  let full = Desk.here
  guard full != home else { return skip("another app goes to full screen: it did not") }
  check("on all desktops: neither the window nor the border is on the other app's Space", !desktops.contains(full))
  checkSpaces("on all desktops, the user elsewhere", desktops, isHere: false)
  startAgain("on all desktops, started from elsewhere", desktops)
  scene("back from the other app's full screen", late: 0.5) {
    other.does("unstage")
    wait { Desk.here == home }
    pause(0.8)
    other.does("clean")
  }
  checkSpaces("on all desktops, the user back", desktops, isHere: true)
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
  window.does("toolbar")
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
  checkOrder("in full screen: the border is over the popover", over: popover)
  let width = ui { NSScreen.screens[0].frame.width }
  let toolbar = Desk.order(of: window.pid).map(\.size).first { $0.width == width && $0.height < 120 }
  check("in full screen: the toolbar is a window of its own", toolbar != nil)
  checkOrder("in full screen: the border is over the toolbar", over: toolbar)
  window.does("cover")
  checkOrder("in full screen: the border is under a smaller window of the same app", over: popover, under: document)
  window.does("uncover")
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
  checkQuietStart()
  checkSmallBar()
  checkTiny()
  checkOnly()
  checkShortcutAfterText()
  checkMissionControl()
  checkElsewhere()
  checkAllDesktops()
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
