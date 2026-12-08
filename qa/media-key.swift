import AppKit
import CoreGraphics
if CommandLine.arguments[1] == "click" {
    let app = CommandLine.arguments[2]
    guard let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements], kCGNullWindowID) as? [[String:Any]],
          let win = windows.first(where: {($0[kCGWindowOwnerName as String] as? String) == app && ($0[kCGWindowLayer as String] as? Int) == 0}),
          let bounds = win[kCGWindowBounds as String] as? [String:CGFloat] else { exit(2) }
    let point = CGPoint(x: bounds["X"]! + bounds["Width"]! * 0.55, y: bounds["Y"]! + bounds["Height"]! * 0.60)
    for type in [CGEventType.leftMouseDown,.leftMouseUp] {
        CGEvent(mouseEventSource:nil,mouseType:type,mouseCursorPosition:point,mouseButton:.left)?.post(tap:.cghidEventTap)
        Thread.sleep(forTimeInterval:0.09)
    }
    exit(0)
}
let code = Int(CommandLine.arguments[1])!
print("macOS event posting allowed:", CGPreflightPostEventAccess())
for state in [0xA, 0xB] {
    let event = NSEvent.otherEvent(with: .systemDefined, location: .zero,
        modifierFlags: NSEvent.ModifierFlags(rawValue: UInt(state << 8)),
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil,
        subtype: 8, data1: (code << 16) | (state << 8), data2: -1)
    event?.cgEvent?.post(tap: .cghidEventTap)
    Thread.sleep(forTimeInterval: 0.07)
}
