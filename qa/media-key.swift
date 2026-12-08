import AppKit
import CoreGraphics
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
