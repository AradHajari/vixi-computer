// Windows on a Space the user is not in, as nearly all are while they are in a full-screen app. macOS goes on drawing those,
// and Vixi's panels stay with them: the live preview shows both. There is no public way to ask about them.
import AppKit

enum Spaces {
  private static let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
  private static func symbol<T>(_ name: String, as type: T.Type) -> T? {
    skyLight.flatMap { dlsym($0, name) }.map { unsafeBitCast($0, to: type) }
  }

  private static let connection = symbol("SLSMainConnectionID", as: (@convention(c) () -> Int32).self)?() ?? 0
  private static let isOrderedIn = symbol(
    "SLSWindowIsOrderedIn", as: (@convention(c) (Int32, UInt32, UnsafeMutablePointer<UInt8>) -> Int32).self)
  private static let spacesOf = symbol(
    "SLSCopySpacesForWindows", as: (@convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?).self)
  private static let move = symbol(
    "SLSMoveWindowsToManagedSpace", as: (@convention(c) (Int32, CFArray, UInt64) -> Void).self)

  /// The Space of a window that is not on any screen. None if it is minimized, or its app hidden.
  static func away(_ window: UInt32) -> UInt64? {
    var isIn: UInt8 = 0
    guard move != nil, let isOrderedIn, isOrderedIn(connection, window, &isIn) == 0, isIn != 0 else { return nil }
    return of(window).first
  }

  private static func of(_ window: UInt32) -> [UInt64] {
    let all: CInt = 7
    return spacesOf?(connection, all, [window] as CFArray)?.takeRetainedValue() as? [UInt64] ?? []
  }

  /// Puts a panel there. It is seen from the next time on, if it has stayed: a border without its window must never be seen.
  static func put(_ panel: NSPanel, above window: UInt32, in space: UInt64) {
    let number = UInt32(panel.windowNumber)
    if panel.isVisible, of(number) == [space] { return panel.alphaValue = 1 }
    panel.alphaValue = 0
    // AppKit would fetch it back.
    panel.collectionBehavior.remove(.moveToActiveSpace)
    panel.order(.above, relativeTo: Int(window))
    move?(connection, [number] as CFArray, space)
  }
}
